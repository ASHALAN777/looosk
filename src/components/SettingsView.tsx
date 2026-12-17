import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileClock,
  GripVertical,
  HelpCircle,
  History,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  Mail,
  MessageCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  AI_PROVIDER_PRESETS,
  AiChatModelConfig,
  AiModelCapability,
  AiModelProvider,
  AiProviderPresetId,
  BUILT_IN_AI_MODELS,
  BUILT_IN_SPEECH_MODELS,
  fetchLiveProviderModels,
  getCachedProviderModels,
  loadSavedCustomModels,
  loadSelectedEndpointUrl,
  loadSelectedModelId,
  loadSelectedProvider,
  loadSelectedSpeechModelId,
  saveCustomModels,
  saveSelectedEndpointUrl,
  saveSelectedModelId,
  saveSelectedProvider,
  saveSelectedSpeechModelId,
  validateCustomModelInput,
} from '../lib/aiModels';
import { useByokApiKey } from '../lib/byokKeyMemory';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
import { ByokSessionKeyPanel } from './ByokSessionKeyPanel';
import { INDUSTRY_BLUEPRINTS, IndustryBlueprint } from '../lib/blueprints';
import {
  SMTP_PRESETS,
  SmtpSettingsConfig,
  connectOutlookEmailWithPopup,
  disconnectOutlookEmail,
  getOutlookAccountEmail,
  getOutlookEmailToken,
  getSmtpRuntimeConfig,
  setSmtpRuntimeConfig,
} from '../lib/emailProviders';
import {
  connectGoogleWorkspace,
  getGoogleWorkspaceConnectionInfo,
  revokeGoogleWorkspaceAccess,
} from '../lib/googleWorkspaceAuth';
import { isByosProviderConnected } from '../lib/byosFiles';
import {
  OAuthAvailabilityConfig,
  OAuthSetupRequiredError,
  fetchOAuthAvailability,
} from '../lib/oauthPopup';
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
  externalTokenStore,
} from '../lib/storageProviders';
import {
  Activity,
  AuditLogEntry,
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
  EmailProviderId,
  FIELD_LIMITS,
  PipelineDefinition,
  PipelineStageConfig,
  Quote,
  StaffInvite,
  StorageProviderId,
  StorageQuotaStatus,
  SyncStatus,
  TEAM_ROLES,
  TeamMember,
  TeamRole,
  Workspace,
  WorkspaceBackupSnapshot,
  WorkspaceMember,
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

export type SettingsTabId = 'general' | 'byos' | 'byok' | 'team' | 'security' | 'trash';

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
  byosSyncPaused?: boolean;
  byosSyncPausedReason?: string | null;
  retryingByosSync?: boolean;
  conflictCopies?: ConflictCopyRecord[];
  pendingSyncCount?: number;
  storageQuotaWarning?: StorageQuotaStatus | null;
  onRetryByosSync?: () => Promise<void>;
  activeStorageProvider?: StorageProviderId;
  activeEmailProvider?: EmailProviderId;
  onChangeStorageProvider?: (id: StorageProviderId) => void;
  onConnectStorage?: (id: StorageProviderId, token?: string) => Promise<void>;
  onDisconnectStorage?: (id: StorageProviderId) => Promise<void>;
  onChangeEmailProvider?: (id: EmailProviderId) => void;
  onReplayWalkthrough?: () => void;
  onDeleteWorkspace?: (options?: { deleteAuthAccount?: boolean }) => Promise<void>;
  billingSummary?: WorkspaceBillingSummary;
  activeStaffCount?: number;
  isPlanActive?: boolean;
  activeTab?: SettingsTabId;
  onTabChange?: (tab: SettingsTabId) => void;
  onNavigateBilling?: () => void;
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
  { id: 'byok', label: 'BYOK AI & Integrations', icon: KeyRound },
  { id: 'team', label: 'Team & Roles', icon: Users },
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
  teamMembers,
  workspaceMembers = [],
  inviteCodes = [],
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
  byosSyncPaused = false,
  byosSyncPausedReason = null,
  retryingByosSync = false,
  conflictCopies = [],
  pendingSyncCount = 0,
  storageQuotaWarning = null,
  onRetryByosSync,
  activeStorageProvider = 'none',
  activeEmailProvider = 'gmail',
  onChangeStorageProvider,
  onConnectStorage,
  onDisconnectStorage,
  onChangeEmailProvider,
  onReplayWalkthrough,
  onDeleteWorkspace,
  billingSummary,
  activeStaffCount = 0,
  isPlanActive,
  activeTab,
  onTabChange,
  onNavigateBilling,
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
  const [monthlyGoal, setMonthlyGoal] = useState(String(workspace?.monthlyGoal ?? 35000));
  const [savingWs, setSavingWs] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const [applyingBlueprintId, setApplyingBlueprintId] = useState<string | null>(null);
  const [blueprintNotice, setBlueprintNotice] = useState<string | null>(null);

  const [memberName, setMemberName] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  const [memberRole, setMemberRole] = useState<TeamRole>('Sales Rep');
  const [memberQuota, setMemberQuota] = useState('15000');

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

  // Global AI Model & Speech-to-Text Routing State
  const { apiKey: byokKey, hasKey: hasByokKey, setKey: setByokKey, clearKey: clearByokKey } =
    useByokApiKey();
  const [keyDraft, setKeyDraft] = useState(byokKey);
  const [showKeyPassword, setShowKeyPassword] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<AiProviderPresetId>(() =>
    loadSelectedProvider({ isDemoMode })
  );
  const [customEndpointUrl, setCustomEndpointUrl] = useState<string>(() =>
    loadSelectedEndpointUrl({ isDemoMode })
  );
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [showManualCustomModel, setShowManualCustomModel] = useState(false);

  const [aiCustomModels, setAiCustomModels] = useState<AiChatModelConfig[]>(() =>
    loadSavedCustomModels({ isDemoMode })
  );
  const [selectedGeneralModelId, setSelectedGeneralModelId] = useState<string>(() =>
    loadSelectedModelId({ isDemoMode })
  );
  const [selectedSpeechModelId, setSelectedSpeechModelId] = useState<string>(() =>
    loadSelectedSpeechModelId({ isDemoMode })
  );
  const [aiLabelDraft, setAiLabelDraft] = useState('');
  const [aiModelIdDraft, setAiModelIdDraft] = useState('');
  const [aiProviderDraft, setAiProviderDraft] = useState<AiModelProvider>('custom-api');
  const [aiCapabilityDraft, setAiCapabilityDraft] = useState<AiModelCapability>('general');
  const [aiEndpointDraft, setAiEndpointDraft] = useState('');
  const [aiFormError, setAiFormError] = useState<string | null>(null);
  const [aiSavedNotice, setAiSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    setKeyDraft(byokKey);
  }, [byokKey]);

  // BYOS Integrations, Email Adapters & WhatsApp Country Code State
  const [defaultCountryCode, setDefaultCountryCode] = useState(
    workspace?.defaultCountryCode || '+1'
  );
  const [savingCountryCode, setSavingCountryCode] = useState(false);
  const [integrationNotice, setIntegrationNotice] = useState<string | null>(null);
  const [integrationError, setIntegrationError] = useState<string | null>(null);
  const [connectingStorage, setConnectingStorage] = useState<StorageProviderId | null>(null);
  const [connectingOutlook, setConnectingOutlook] = useState(false);
  const [outlookConnected, setOutlookConnected] = useState(() => Boolean(getOutlookEmailToken()));
  const [outlookEmailLabel, setOutlookEmailLabel] = useState<string | null>(() =>
    getOutlookAccountEmail()
  );
  const [oauthAvailability, setOauthAvailability] = useState<OAuthAvailabilityConfig | null>(null);
  const [oauthSetupGuide, setOauthSetupGuide] = useState<{
    provider: 'microsoft' | 'dropbox' | 'google';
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

  // Danger Zone & Team Invites / Staff Visibility
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);
  const [inviteEmailDraft, setInviteEmailDraft] = useState('');
  const [invitingMember, setInvitingMember] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);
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
  const [togglingAi, setTogglingAi] = useState(false);
  const [conflictBusyId, setConflictBusyId] = useState<string | null>(null);

  const allowTeamManagement = canManageTeam(accessContext);
  const allowStorageManagement = canManageStorageConnections(accessContext);
  const allowWorkspaceDeletion = canDeleteWorkspace(accessContext);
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

  useEffect(() => {
    if (workspace) {
      setName(workspace.name);
      setIndustry(workspace.industry);
      setCurrency(workspace.baseCurrency || workspace.currency || 'USD');
      setMonthlyGoal(String(workspace.monthlyGoal));
      setDefaultCountryCode(workspace.defaultCountryCode || '+1');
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

  const handleSelectProvider = (newProvider: AiProviderPresetId) => {
    setSelectedProvider(newProvider);
    saveSelectedProvider(newProvider, { isDemoMode });
    setFetchError(null);

    const preset = AI_PROVIDER_PRESETS[newProvider];
    const cached = getCachedProviderModels(newProvider);

    if (cached) {
      const recGen =
        cached.recommendedGeneralId ||
        cached.generalModels[0]?.id ||
        preset.recommendedGeneralId;
      setSelectedGeneralModelId(recGen);
      saveSelectedModelId(recGen, { isDemoMode });

      const recSpeech =
        cached.recommendedSpeechId ||
        cached.speechModels[0]?.id ||
        preset.recommendedSpeechId;
      setSelectedSpeechModelId(recSpeech);
      saveSelectedSpeechModelId(recSpeech, { isDemoMode });
    } else {
      setSelectedGeneralModelId(preset.recommendedGeneralId);
      saveSelectedModelId(preset.recommendedGeneralId, { isDemoMode });

      setSelectedSpeechModelId(preset.recommendedSpeechId);
      saveSelectedSpeechModelId(preset.recommendedSpeechId, { isDemoMode });
    }
  };

  const handleFetchModels = async (keyOverride?: string) => {
    if (isDemoMode) {
      onRequireAuth?.('BYOK Live Model Fetching');
      return;
    }
    const keyToUse = (keyOverride ?? keyDraft ?? byokKey).trim();
    if (!keyToUse) {
      setFetchError(
        `Please enter your ${AI_PROVIDER_PRESETS[selectedProvider].label} API key first.`
      );
      return;
    }

    setByokKey(keyToUse);
    setFetchingModels(true);
    setFetchError(null);

    const result = await fetchLiveProviderModels({
      provider: selectedProvider,
      endpointUrl: selectedProvider === 'custom-api' ? customEndpointUrl : undefined,
      apiKey: keyToUse,
    });

    setFetchingModels(false);

    if (!result.ok) {
      setFetchError(result.error || 'Failed to fetch models from provider.');
      return;
    }

    if (result.recommendedGeneralId) {
      setSelectedGeneralModelId(result.recommendedGeneralId);
      saveSelectedModelId(result.recommendedGeneralId, { isDemoMode });
    } else if (result.generalModels.length > 0) {
      setSelectedGeneralModelId(result.generalModels[0].id);
      saveSelectedModelId(result.generalModels[0].id, { isDemoMode });
    }

    if (result.recommendedSpeechId) {
      setSelectedSpeechModelId(result.recommendedSpeechId);
      saveSelectedSpeechModelId(result.recommendedSpeechId, { isDemoMode });
    } else if (result.speechModels.length > 0) {
      setSelectedSpeechModelId(result.speechModels[0].id);
      saveSelectedSpeechModelId(result.speechModels[0].id, { isDemoMode });
    }

    setAiSavedNotice(
      `Loaded live models from ${AI_PROVIDER_PRESETS[selectedProvider].label}.`
    );
    scheduleNoticeClear(() => setAiSavedNotice(null), 3500);
  };

  const handleSaveCustomAiModel = (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      onRequireAuth?.('BYOK AI Model Configuration');
      return;
    }
    if (workspaceLocked) return;
    setAiFormError(null);
    const res = validateCustomModelInput({
      label: aiLabelDraft,
      modelId: aiModelIdDraft,
      provider: aiProviderDraft,
      capability: aiCapabilityDraft,
      endpointUrl: aiProviderDraft === 'custom-api' ? aiEndpointDraft : undefined,
    });
    if (!res.ok) {
      setAiFormError(res.error);
      return;
    }
    const updated = [...aiCustomModels, res.model];
    setAiCustomModels(updated);
    saveCustomModels(updated, { isDemoMode });
    if (res.model.capability === 'speech') {
      setSelectedSpeechModelId(res.model.id);
      saveSelectedSpeechModelId(res.model.id, { isDemoMode });
    } else {
      setSelectedGeneralModelId(res.model.id);
      saveSelectedModelId(res.model.id, { isDemoMode });
    }
    setAiLabelDraft('');
    setAiModelIdDraft('');
    setAiEndpointDraft('');
    setAiSavedNotice(`Added "${res.model.label}" (${res.model.modelId}) and set as active.`);
    scheduleNoticeClear(() => setAiSavedNotice(null), 3500);
  };

  const handleRemoveCustomAiModel = (id: string) => {
    if (workspaceLocked) return;
    const updated = aiCustomModels.filter((m) => m.id !== id);
    setAiCustomModels(updated);
    saveCustomModels(updated, { isDemoMode });
    if (selectedGeneralModelId === id) {
      const fallback = AI_PROVIDER_PRESETS[selectedProvider].recommendedGeneralId;
      setSelectedGeneralModelId(fallback);
      saveSelectedModelId(fallback, { isDemoMode });
    }
    if (selectedSpeechModelId === id) {
      const fallback = AI_PROVIDER_PRESETS[selectedProvider].recommendedSpeechId;
      setSelectedSpeechModelId(fallback);
      saveSelectedSpeechModelId(fallback, { isDemoMode });
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      onRequireAuth?.('Team Staff Invites');
      return;
    }
    if (workspaceLocked || !memberName.trim() || !memberEmail.trim()) return;
    await actions.createTeamMember({
      name: memberName.trim(),
      email: memberEmail.trim(),
      role: memberRole,
      monthlyQuota: roundCurrencyAmount(Math.max(0, Number(memberQuota) || 0), currency),
      active: true,
    });
    setMemberName('');
    setMemberEmail('');
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      onRequireAuth?.('Team Staff Invites');
      return;
    }
    if (workspaceLocked || !allowTeamManagement || !inviteEmailDraft.trim()) return;
    setInvitingMember(true);
    setInviteError(null);
    setInviteNotice(null);
    try {
      const created = await actions.createStaffInvite(inviteEmailDraft.trim());
      setInviteEmailDraft('');
      setInviteNotice(`Generated invite code ${created.code} for ${created.email}.`);
      scheduleNoticeClear(() => setInviteNotice(null), 4000);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Unable to generate invite code.');
    } finally {
      setInvitingMember(false);
    }
  };

  const handleCopyInviteLink = async (inv: StaffInvite) => {
    const link = `${window.location.origin}/signup?invite=${encodeURIComponent(inv.code)}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopiedInviteId(inv.id);
      scheduleNoticeClear(() => setCopiedInviteId(null), 2000);
    } catch {
      setInviteNotice(`Invite link: ${link}`);
    }
  };

  const handleToggleStaffVisibility = async (mode: 'all' | 'assigned') => {
    if (isDemoMode) {
      onRequireAuth?.('Team Staff Invites');
      return;
    }
    if (!allowTeamManagement || savingVisibility) return;
    setSavingVisibility(true);
    setInviteError(null);
    try {
      await actions.updateWorkspace({ staffVisibilityMode: mode });
      setInviteNotice(
        mode === 'assigned'
          ? 'Staff visibility locked to Assigned Deals & Activities Only.'
          : 'Staff visibility set to All Company Deals & Activities.'
      );
      scheduleNoticeClear(() => setInviteNotice(null), 3500);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Unable to update staff visibility mode.');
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

  const handleSaveCountryCode = async () => {
    if (workspaceLocked) return;
    const clean = defaultCountryCode.trim().startsWith('+')
      ? defaultCountryCode.trim()
      : `+${defaultCountryCode.trim().replace(/\D/g, '') || '1'}`;
    setSavingCountryCode(true);
    try {
      await actions.updateWorkspace({ defaultCountryCode: clean });
      setDefaultCountryCode(clean);
      setIntegrationNotice(`Saved default WhatsApp country code (${clean}).`);
      scheduleNoticeClear(() => setIntegrationNotice(null), 3000);
    } finally {
      setSavingCountryCode(false);
    }
  };

  const handleSaveSmtpInMemory = (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      onRequireAuth?.('Email Provider Integration (Gmail / Outlook / SMTP)');
      return;
    }
    if (workspaceLocked) return;
    setIntegrationError(null);
    if (!smtpHost.trim() || !smtpUsername.trim() || !smtpAppPassword.trim()) {
      setIntegrationError('SMTP Host, Email/Username, and App Password are required.');
      return;
    }
    setSmtpRuntimeConfig({
      preset: smtpPreset,
      host: smtpHost.trim(),
      port: smtpPort,
      username: smtpUsername.trim(),
      fromEmail: smtpFromEmail.trim() || smtpUsername.trim(),
      fromName: smtpFromName.trim() || workspace?.name || 'Veylo CRM',
      appPassword: smtpAppPassword,
    });
    onChangeEmailProvider?.('smtp');
    setIntegrationNotice(
      'SMTP configuration saved in session memory only (never stored in database or localStorage).'
    );
    scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
  };

  const handleStorageAction = async (
    id: StorageProviderId,
    mode: 'connect' | 'disconnect'
  ) => {
    if (isDemoMode) {
      onRequireAuth?.('Cloud & Local Storage Sync (BYOS)');
      return;
    }
    if (mode === 'connect' && workspaceLocked) return;
    setIntegrationError(null);
    setIntegrationNotice(null);
    setOauthSetupGuide(null);
    setConnectingStorage(id);
    try {
      if (mode === 'connect') {
        onChangeStorageProvider?.(id);
        await onConnectStorage?.(id);
        const acct =
          id === 'onedrive'
            ? externalTokenStore.getOneDriveAccountEmail()
            : id === 'dropbox'
              ? externalTokenStore.getDropboxAccountEmail()
              : id === 'google-drive'
                ? getGoogleWorkspaceConnectionInfo().email
                : null;
        setIntegrationNotice(
          acct ? `Connected ${id} (${acct}).` : `Connected ${id} storage adapter.`
        );
      } else {
        await onDisconnectStorage?.(id);
        setIntegrationNotice(`Disconnected ${id} and wiped in-memory session tokens.`);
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
      setIntegrationError(err instanceof Error ? err.message : 'Storage operation failed.');
    } finally {
      setConnectingStorage(null);
    }
  };

  const handleGmailEmailAction = async (mode: 'connect' | 'disconnect') => {
    if (isDemoMode) {
      onRequireAuth?.('Email Provider Integration (Gmail / Outlook / SMTP)');
      return;
    }
    if (mode === 'connect' && workspaceLocked) return;
    setIntegrationError(null);
    setIntegrationNotice(null);
    setOauthSetupGuide(null);
    try {
      if (mode === 'connect') {
        const res = await connectGoogleWorkspace();
        onChangeEmailProvider?.('gmail');
        setIntegrationNotice(
          res.email
            ? `Connected Gmail email account (${res.email}).`
            : 'Connected Gmail email account.'
        );
      } else {
        await revokeGoogleWorkspaceAccess();
        setIntegrationNotice('Disconnected Gmail email session token.');
      }
      scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
    } catch (err) {
      setIntegrationError(
        err instanceof Error ? err.message : 'Unable to update Gmail connection.'
      );
    }
  };

  const handleOutlookConnect = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Email Provider Integration (Gmail / Outlook / SMTP)');
      return;
    }
    if (workspaceLocked) return;
    setIntegrationError(null);
    setIntegrationNotice(null);
    setOauthSetupGuide(null);
    setConnectingOutlook(true);
    try {
      const res = await connectOutlookEmailWithPopup();
      setOutlookConnected(true);
      setOutlookEmailLabel(res.accountEmail);
      onChangeEmailProvider?.('outlook');
      setIntegrationNotice(
        res.accountEmail
          ? `Connected Microsoft Outlook (${res.accountEmail}).`
          : 'Connected Microsoft Outlook / 365.'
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
      setIntegrationError(err instanceof Error ? err.message : 'Unable to connect Outlook.');
    } finally {
      setConnectingOutlook(false);
    }
  };

  const handleOutlookDisconnect = () => {
    disconnectOutlookEmail();
    setOutlookConnected(false);
    setOutlookEmailLabel(null);
    setIntegrationNotice('Disconnected Microsoft Outlook and wiped session token.');
    scheduleNoticeClear(() => setIntegrationNotice(null), 3500);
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

  const pendingInvitesCount = useMemo(
    () =>
      inviteCodes.filter(
        (inv) =>
          inv.status === 'pending' &&
          (!inv.expiresAt || new Date(inv.expiresAt).getTime() > Date.now())
      ).length,
    [inviteCodes]
  );

  return (
    <div className="w-full max-w-5xl space-y-6">
      {/* Horizontal Scrollable Tab Bar */}
      <div
        role="tablist"
        aria-label="Settings sections"
        data-testid="settings-tab-bar"
        className="flex items-center gap-1 overflow-x-auto no-scrollbar border-b border-slate-200 bg-white px-2 sm:px-4 rounded-t-xl border-x border-t"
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
              className={`min-h-[44px] px-3.5 py-2.5 text-xs font-medium inline-flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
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

      {/* Unpaid / Expired Notice inside Settings */}
      {workspaceLocked && (
        <div
          data-testid="settings-pass-locked-banner"
          className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-semibold text-amber-950 flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>Workspace Pass Required for CRM Features, Storage Sync &amp; Team Management</span>
            </p>
            <p className="text-xs text-amber-900 leading-relaxed">
              General settings, read-only BYOS storage status, and Security &amp; Account Deletion remain accessible while locked. If you connected Google Drive, OneDrive, Dropbox, or a Local Folder before expiry, your files remain accessible directly inside your own Drive or Folder.
            </p>
          </div>
          {goBilling && (
            <button
              type="button"
              data-testid="settings-unlock-billing-btn"
              onClick={() => goBilling()}
              className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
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
            className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4"
          >
            <div>
              <h2 className="text-base font-semibold text-slate-900 font-display">
                Business Workspace Profile
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Configure reporting currency and monthly closed-won revenue target
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Workspace Name
                </label>
                <input
                  type="text"
                  required
                  maxLength={FIELD_LIMITS.workspaceName}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Industry</label>
                <input
                  type="text"
                  required
                  maxLength={FIELD_LIMITS.industry}
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value)}
                  className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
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
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Monthly Revenue Goal ({currency})
                </label>
                <input
                  type="number"
                  min={0}
                  step={getCurrencyStep(currency)}
                  placeholder={getCurrencyPlaceholder(currency)}
                  value={monthlyGoal}
                  onChange={(e) => setMonthlyGoal(e.target.value)}
                  className="w-full h-9 px-3 text-sm font-mono tabular-nums border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-emerald-700 font-medium">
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
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                  <Layers className="w-4 h-4 text-blue-600" />
                  <span>1-Click Industry Blueprints</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Configure multi-pipeline stages, custom fields, and channel templates for your business model
                </p>
              </div>
            </div>

            {blueprintNotice && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                {blueprintNotice}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {INDUSTRY_BLUEPRINTS.map((bp) => {
                const isApplying = applyingBlueprintId === bp.id;
                return (
                  <div
                    key={bp.id}
                    className="p-4 border border-slate-200 rounded-xl bg-slate-50/70 flex flex-col justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{bp.name}</h3>
                        <span className="text-xs font-mono tabular-nums text-slate-500">
                          {bp.pipelines.length} pipelines
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-600 leading-relaxed">{bp.tagline}</p>
                      <p className="mt-2 text-xs text-slate-500">
                        Includes: {bp.customFields.map((f) => f.label).join(', ')} ·{' '}
                        {bp.starterCampaigns[0]?.kind}
                      </p>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={isApplying || workspaceLocked}
                        onClick={() => handleApplyBlueprint(bp)}
                        className="h-9 px-3 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {isApplying ? 'Applying...' : 'Apply Blueprint'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Drag-and-Drop Pipeline Stage Architect */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Pipeline Stage Architect (Drag &amp; Drop)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Customize stage order, names, forecast probabilities, and deal outcome types per pipeline
                </p>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={activePipeline?.id || 'pipe_sales'}
                  onChange={(e) => setSelectedPipelineId(e.target.value)}
                  aria-label="Select pipeline to edit"
                  className="h-9 px-2.5 text-xs font-medium bg-white border border-slate-200 rounded-lg"
                >
                  {pipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      Pipeline: {p.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={workspaceLocked}
                  onClick={async () => {
                    setStages(DEFAULT_PIPELINE_STAGES);
                    await actions.updateCustomStages(DEFAULT_PIPELINE_STAGES, activePipeline?.id);
                  }}
                  className="h-9 px-3 text-xs font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Reset Defaults</span>
                </button>
              </div>
            </div>

            <div className="space-y-2">
              {stages.map((s, idx) => {
                const inUse = deals.some((d) => d.stage === s.stage);
                return (
                  <div
                    key={s.id}
                    draggable={!workspaceLocked}
                    onDragStart={() => setDragStageIdx(idx)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleStageDrop(idx)}
                    className="flex flex-wrap items-center gap-2.5 p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <GripVertical className="w-4 h-4 text-slate-400 cursor-grab shrink-0" />
                    <input
                      type="text"
                      value={s.stage}
                      maxLength={80}
                      disabled={workspaceLocked}
                      onChange={(e) =>
                        setStages((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, stage: e.target.value } : item))
                        )
                      }
                      className="flex-1 min-w-[160px] h-8 px-2.5 text-xs font-medium bg-white border border-slate-200 rounded-md"
                    />
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs text-slate-500">Prob %</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        disabled={workspaceLocked}
                        value={s.defaultProbability}
                        onChange={(e) =>
                          setStages((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    defaultProbability: Math.max(
                                      0,
                                      Math.min(100, Number(e.target.value) || 0)
                                    ),
                                  }
                                : item
                            )
                          )
                        }
                        className="w-16 h-8 px-2 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-md"
                      />
                    </div>
                    <select
                      value={s.kind}
                      disabled={workspaceLocked}
                      onChange={(e) =>
                        setStages((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? { ...item, kind: e.target.value as PipelineStageConfig['kind'] }
                              : item
                          )
                        )
                      }
                      className="h-8 px-2 text-xs bg-white border border-slate-200 rounded-md"
                    >
                      <option value="open">Open Stage</option>
                      <option value="won">Closed Won</option>
                      <option value="lost">Closed Lost</option>
                    </select>
                    <button
                      type="button"
                      disabled={workspaceLocked || inUse || stages.length <= 2}
                      onClick={async () => {
                        const next = stages.filter((_, i) => i !== idx);
                        setStages(next);
                        await actions.updateCustomStages(next, activePipeline?.id);
                      }}
                      title={inUse ? 'Stage has active deals' : 'Delete stage'}
                      className="p-1.5 text-slate-400 hover:text-red-600 disabled:opacity-30 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>

            <form
              onSubmit={handleAddStage}
              className="flex flex-wrap items-center justify-between gap-3 pt-2"
            >
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                <input
                  type="text"
                  placeholder="New stage name..."
                  value={newStageName}
                  disabled={workspaceLocked}
                  onChange={(e) => setNewStageName(e.target.value)}
                  maxLength={80}
                  className="h-9 px-3 text-xs bg-slate-50 border border-slate-200 rounded-lg w-full sm:w-48 focus:outline-none focus:bg-white focus:border-blue-600"
                />
                <input
                  type="number"
                  min={0}
                  max={100}
                  disabled={workspaceLocked}
                  value={newStageProb}
                  onChange={(e) => setNewStageProb(e.target.value)}
                  className="w-16 h-9 px-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg"
                />
                <button
                  type="submit"
                  disabled={workspaceLocked}
                  className="h-9 px-3 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 disabled:opacity-50 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Stage</span>
                </button>
              </div>

              <div className="flex items-center gap-3">
                {stageNotice && (
                  <span className="text-xs font-medium text-emerald-700">Stages saved.</span>
                )}
                <button
                  type="button"
                  disabled={workspaceLocked}
                  onClick={handleSaveStages}
                  className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Save Stage Changes
                </button>
              </div>
            </form>
          </div>

          {/* Drag-and-Drop Custom Fields Builder */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Custom Fields Builder (Drag &amp; Drop)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Add bespoke fields to Contacts, Companies, or Deals — rendered in forms and record drawers
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
                {(['deal', 'contact', 'company'] as CustomFieldEntity[]).map((entity) => (
                  <button
                    key={entity}
                    type="button"
                    onClick={() => setFieldEntityTab(entity)}
                    className={`px-3 py-1 text-xs font-medium rounded-md capitalize whitespace-nowrap shrink-0 cursor-pointer ${
                      fieldEntityTab === entity
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {entity}s
                  </button>
                ))}
              </div>
            </div>

            <form
              onSubmit={handleAddCustomField}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 bg-slate-50 border border-slate-200 rounded-lg p-3"
            >
              <input
                type="text"
                required
                disabled={workspaceLocked}
                placeholder="Field label (e.g. Contract Term, Budget Tier)..."
                value={newFieldLabel}
                onChange={(e) => setNewFieldLabel(e.target.value)}
                maxLength={80}
                className="sm:col-span-4 h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg"
              />
              <select
                value={newFieldType}
                disabled={workspaceLocked}
                onChange={(e) => setNewFieldType(e.target.value as CustomFieldType)}
                className="sm:col-span-3 h-9 px-2.5 text-sm bg-white border border-slate-200 rounded-lg"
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
                  className="sm:col-span-3 h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg"
                />
              ) : (
                <div className="sm:col-span-3 flex items-center text-xs text-slate-400 px-2">
                  Standard {newFieldType} input
                </div>
              )}
              <button
                type="submit"
                disabled={workspaceLocked}
                className="sm:col-span-2 h-9 px-3 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium rounded-lg inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Field</span>
              </button>
            </form>

            {filteredFields.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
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
                    className="flex items-center justify-between gap-3 p-3 bg-white border border-slate-200 rounded-lg"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <GripVertical className="w-4 h-4 text-slate-400 cursor-grab shrink-0" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 truncate">{field.label}</p>
                        <p className="text-xs text-slate-500 truncate">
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
                      className="p-1.5 text-slate-400 hover:text-red-600 disabled:opacity-40 cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Data Portability Snapshot (Hidden export when unpaid/expired per spec) */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-700" />
                  <span>Workspace JSON Snapshot</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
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
                    className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Export Full Backup (.json)</span>
                  </button>

                  <label className="h-9 px-3.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer">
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
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3 leading-relaxed">
                If you connected Google Drive, Microsoft OneDrive, Dropbox, or a Local Folder before expiry, your files remain directly accessible inside your own Drive or Folder. Purchase a pass in Pricing &amp; Billing to unlock workspace sync and exports.
              </p>
            )}

            {backupError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                {backupError}
              </div>
            )}

            {backupNotice && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                {backupNotice}
              </div>
            )}

            {pendingRestore && !workspaceLocked && (
              <div className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3">
                <div className="text-xs text-amber-950">
                  <p className="font-semibold">
                    Ready to restore &ldquo;{pendingRestore.workspace.name}&rdquo;
                  </p>
                  <p className="mt-1 font-mono tabular-nums text-amber-900">
                    {(pendingRestore.companies || []).length} companies ·{' '}
                    {(pendingRestore.contacts || []).length} contacts ·{' '}
                    {(pendingRestore.deals || []).length} deals ·{' '}
                    {(pendingRestore.activities || []).length} activities ·{' '}
                    {(pendingRestore.quotes || []).length} quotes
                  </p>
                  <p className="mt-1 text-amber-800">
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
                    className="h-9 px-3 text-xs font-medium text-slate-700 hover:bg-amber-100 rounded-lg cursor-pointer"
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
              className="bg-white border border-red-200 rounded-xl p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-base font-semibold text-red-900 font-display">
                    Danger Zone · Delete Workspace
                  </h2>
                  <p className="text-xs text-red-700 mt-0.5">
                    Permanently deletes this workspace cache and removes workspace records. Type{' '}
                    <span className="font-mono font-semibold">DELETE</span> to confirm.
                  </p>
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-red-900 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteFullAccount}
                  onChange={(e) => setDeleteFullAccount(e.target.checked)}
                  className="mt-0.5 rounded border-red-300 text-red-600 focus:ring-red-500"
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
                  className="h-9 px-3 text-xs bg-white border border-red-200 rounded-lg w-full sm:w-48 focus:outline-none focus:border-red-500"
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
            className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                  <Cloud className="w-4 h-4 text-blue-600" />
                  <span>Bring Your Own Storage (BYOS)</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Strict customer-owned partitioned JSON storage (500 records / 512 KB partitions, journaled writes &amp; IndexedDB offline cache)
                </p>
              </div>
              <span className="text-xs font-mono text-slate-600">
                Sync status: {isDemoMode ? 'Sample Demo Vault' : workspaceLocked ? 'Locked' : syncStatus}
              </span>
            </div>

            {!isDemoMode &&
              (syncStatus === 'conflict' ||
                syncStatus === 'read-only' ||
                syncStatus === 'quota-exceeded') && (
                <div
                  role="alert"
                  data-testid="settings-byos-error-banner"
                  className="p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    {syncStatus === 'conflict'
                      ? 'A remote BYOS revision conflict occurred (ETag / rev / checksum mismatch). Review conflict copies below or retry sync.'
                      : syncStatus === 'read-only'
                        ? 'Your selected folder or OAuth token has read-only permissions. Reconnect with write access.'
                        : 'Storage quota exceeded. Export JSON or clear old attachments.'}
                  </span>
                  <button
                    type="button"
                    disabled={retryingByosSync}
                    onClick={() => void (onRetryByosSync ? onRetryByosSync() : actions.retryByosSync())}
                    className="h-8 px-3 bg-amber-900 text-white font-semibold rounded-lg cursor-pointer"
                  >
                    {retryingByosSync ? 'Retrying...' : 'Retry Sync'}
                  </button>
                </div>
              )}

            {integrationError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                {integrationError}
              </div>
            )}

            {integrationNotice && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                {integrationNotice}
              </div>
            )}

            {storageQuotaWarning?.exceeded && (
              <div
                role="alert"
                data-testid="settings-quota-warning"
                className="p-4 bg-red-50 border border-red-200 rounded-xl text-xs text-red-900 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-0.5 min-w-0">
                  <p className="font-semibold">Browser Offline Storage Quota Exceeded</p>
                  <p className="text-red-800">
                    {storageQuotaWarning.message || 'IndexedDB storage is full. Export a JSON backup or remove old local attachments.'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleExportFullBackup}
                    className="h-8 px-3 bg-white border border-red-200 hover:bg-red-100 text-red-900 font-medium rounded-lg cursor-pointer"
                  >
                    Export JSON
                  </button>
                  <button
                    type="button"
                    onClick={() => void actions.dismissStorageQuotaWarning()}
                    className="h-8 px-2.5 text-red-700 hover:text-red-950 font-medium cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {!isDemoMode && pendingSyncCount > 0 && (
              <div
                data-testid="settings-pending-sync-banner"
                className="p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-950 flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  <strong className="font-mono">{pendingSyncCount}</strong> offline CRM edit{pendingSyncCount === 1 ? '' : 's'} queued in IndexedDB — automatically syncing when online.
                </span>
                <span className="text-[11px] text-blue-700">
                  Offline-ready: Deals, Contacts, Companies, Quotes, Tasks &amp; Bookings · Online-only: AI, Billing, Lead Forms &amp; Email Dispatch
                </span>
              </div>
            )}

            {!isDemoMode && conflictCopies.length > 0 && (
              <div
                data-testid="settings-conflict-copies"
                className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3"
              >
                <div>
                  <h3 className="text-xs font-semibold text-amber-950">
                    Sync Conflict Copies ({conflictCopies.length})
                  </h3>
                  <p className="text-xs text-amber-900 mt-0.5">
                    Diverging edits were detected during BYOS cloud sync. The latest revision was kept active and the displaced version is preserved below.
                  </p>
                </div>
                <div className="divide-y divide-amber-200/70 bg-white border border-amber-200 rounded-lg px-3">
                  {conflictCopies.map((copy) => {
                    const busy = conflictBusyId === copy.id;
                    return (
                      <div
                        key={copy.id}
                        className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-slate-900 truncate">
                            {copy.reason} ({copy.source === 'local' ? 'Displaced Local Copy' : 'Displaced Remote Copy'})
                          </p>
                          <p className="text-[11px] text-slate-500 font-mono tabular-nums">
                            {new Date(copy.savedAt).toLocaleString()} · {copy.snapshot.contacts.length} contacts · {copy.snapshot.deals.length} deals
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => downloadWorkspaceBackup(copy.snapshot)}
                            className="h-8 px-2.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-medium rounded-md cursor-pointer"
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
                            className="h-8 px-2.5 bg-amber-900 hover:bg-amber-950 text-white font-medium rounded-md cursor-pointer disabled:opacity-50"
                          >
                            {busy ? 'Restoring...' : 'Restore Copy'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void actions.dismissConflictCopy(copy.id)}
                            className="h-8 px-2 text-slate-500 hover:text-red-700 font-medium cursor-pointer"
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
                className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-950 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0" />
                  <div className="min-w-0">
                    <p className="font-semibold text-amber-950">
                      Cloud sync paused — click Retry Sync to load your existing{' '}
                      <span className="font-mono">{DRIVE_FOLDER_NAME}</span>
                    </p>
                    {byosSyncPausedReason && (
                      <p className="text-amber-900 mt-0.5 leading-relaxed">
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
                  className="h-9 px-3.5 bg-amber-900 hover:bg-amber-950 disabled:opacity-60 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${retryingByosSync ? 'animate-spin' : ''}`} />
                  <span>{retryingByosSync ? 'Retrying Sync...' : 'Retry Sync'}</span>
                </button>
              </div>
            )}

            {oauthSetupGuide && (
              <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl space-y-2 text-xs text-amber-950">
                <p className="font-semibold">
                  One-Time{' '}
                  {oauthSetupGuide.provider === 'microsoft'
                    ? 'Microsoft Entra ID'
                    : oauthSetupGuide.provider === 'google'
                      ? 'Google Cloud Console'
                      : 'Dropbox App'}{' '}
                  OAuth Setup Required
                </p>
                <p className="text-amber-900">
                  Add{' '}
                  <span className="font-mono font-semibold">
                    {oauthSetupGuide.requiredSecrets.join(' + ')}
                  </span>{' '}
                  in environment secrets and register this exact Redirect URI:
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="px-2.5 py-1 bg-white border border-amber-200 rounded-md font-mono text-xs break-all">
                    {oauthSetupGuide.redirectUri}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyCallbackUri(oauthSetupGuide.redirectUri)}
                    className="h-8 px-2.5 bg-amber-900 text-white rounded-md font-medium inline-flex items-center gap-1 cursor-pointer"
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
                <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                  <div>
                    <p className="text-slate-500 font-medium">Selected Storage Provider</p>
                    <p className="mt-1 font-semibold text-slate-900 capitalize">
                      {activeStorageProvider === 'google-drive'
                        ? 'Google Drive'
                        : activeStorageProvider === 'onedrive'
                          ? 'Microsoft OneDrive'
                          : activeStorageProvider === 'dropbox'
                            ? 'Dropbox'
                            : activeStorageProvider === 'local-folder'
                              ? 'Local / Other Drive'
                              : 'Not Connected (Local Cache)'}
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500 font-medium">Connection Status</p>
                    <p className="mt-1 font-mono font-semibold text-amber-800">
                      Read-Only · Sync Locked
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500 font-medium">BYOS Folder Access</p>
                    <p className="mt-1 text-slate-700">
                      Accessible directly inside your own storage provider
                    </p>
                  </div>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Modifying BYOS connections or triggering workspace snapshots requires an active workspace pass. Any files synced to your own Google Drive, Microsoft OneDrive, Dropbox, or Local Folder remain directly accessible in your storage account.
                </p>
              </div>
            ) : (
              <>
            {!allowStorageManagement && !isDemoMode && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>Only your workspace Company Admin can change BYOS storage connections.</span>
              </div>
            )}

            {/* Selector Buttons */}
            <div
              role="radiogroup"
              aria-label="Select storage method"
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5"
            >
              {(
                [
                  {
                    id: 'google-drive',
                    label: 'Google Drive',
                    connected:
                      !isDemoMode &&
                      Boolean(
                        workspace?.storageConnected &&
                          activeStorageProvider === 'google-drive' &&
                          googleInfo.connected
                      ),
                  },
                  {
                    id: 'onedrive',
                    label: 'Microsoft OneDrive',
                    connected:
                      !isDemoMode &&
                      Boolean(
                        workspace?.storageConnected &&
                          activeStorageProvider === 'onedrive' &&
                          externalTokenStore.getOneDriveToken()
                      ),
                  },
                  {
                    id: 'dropbox',
                    label: 'Dropbox',
                    connected:
                      !isDemoMode &&
                      Boolean(
                        workspace?.storageConnected &&
                          activeStorageProvider === 'dropbox' &&
                          externalTokenStore.getDropboxToken()
                      ),
                  },
                  {
                    id: 'local-folder',
                    label: 'Local / Other Drive',
                    connected:
                      !isDemoMode &&
                      Boolean(
                        workspace?.storageConnected &&
                          activeStorageProvider === 'local-folder' &&
                          isByosProviderConnected('local-folder')
                      ),
                  },
                ] as Array<{ id: StorageProviderId; label: string; connected: boolean }>
              ).map((item) => {
                const isSelected = !isDemoMode && activeStorageProvider === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    disabled={!allowStorageManagement || workspaceLocked}
                    data-testid={`storage-select-${item.id}`}
                    onClick={() => {
                      if (isDemoMode) {
                        onRequireAuth?.('Cloud & Local Storage Sync (BYOS)');
                        return;
                      }
                      onChangeStorageProvider?.(item.id);
                    }}
                    className={`px-3.5 py-2.5 text-left border rounded-lg transition-colors cursor-pointer disabled:opacity-60 ${
                      isSelected
                        ? 'border-blue-600 bg-blue-50 text-blue-950'
                        : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <p className="text-xs font-semibold truncate">{item.label}</p>
                    <p className="text-xs text-slate-500 mt-0.5 truncate">
                      {isSelected ? 'Selected' : 'Choose'} ·{' '}
                      {item.connected ? 'Connected' : 'Not connected'}
                    </p>
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Google Drive */}
              <div
                className={`p-4 border rounded-xl space-y-3 ${
                  activeStorageProvider === 'google-drive'
                    ? 'border-blue-400 bg-blue-50/30'
                    : 'border-slate-200 bg-slate-50/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-900">Google Drive (BYOS)</span>
                  {workspace?.storageConnected &&
                  activeStorageProvider === 'google-drive' &&
                  googleInfo.connected ? (
                    <span className="text-xs font-medium text-emerald-700 inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>{googleInfo.email || 'Connected'}</span>
                    </span>
                  ) : (
                    <span className="text-xs text-slate-500">Not connected · drive.file</span>
                  )}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Saves strictly to{' '}
                  <span className="font-mono">
                    {DRIVE_FOLDER_NAME}/{DRIVE_WORKSPACE_FILE_NAME}
                  </span>{' '}
                  using least-privilege <span className="font-mono">drive.file</span> scope.
                </p>
                {allowStorageManagement && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={workspaceLocked || connectingStorage === 'google-drive'}
                      data-testid="connect-google-drive-btn"
                      onClick={() => void handleStorageAction('google-drive', 'connect')}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {connectingStorage === 'google-drive'
                        ? workspace?.storageConnected && activeStorageProvider === 'google-drive'
                          ? 'Syncing...'
                          : 'Connecting...'
                        : workspace?.storageConnected &&
                            activeStorageProvider === 'google-drive'
                          ? 'Sync Google Drive Now'
                          : 'Connect Google Drive'}
                    </button>
                    {workspace?.storageConnected &&
                      activeStorageProvider === 'google-drive' && (
                        <button
                          type="button"
                          onClick={() => void handleStorageAction('google-drive', 'disconnect')}
                          className="h-9 px-3 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Disconnect
                        </button>
                      )}
                  </div>
                )}
              </div>

              {/* Microsoft OneDrive */}
              <div
                className={`p-4 border rounded-xl space-y-3 ${
                  activeStorageProvider === 'onedrive'
                    ? 'border-blue-400 bg-blue-50/30'
                    : 'border-slate-200 bg-slate-50/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-900">Microsoft OneDrive</span>
                  {workspace?.storageConnected &&
                  activeStorageProvider === 'onedrive' &&
                  externalTokenStore.getOneDriveToken() ? (
                    <span className="text-xs font-medium text-emerald-700 inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>{externalTokenStore.getOneDriveAccountEmail() || 'Connected'}</span>
                    </span>
                  ) : (
                    <span className="text-xs text-slate-500">
                      {oauthAvailability?.microsoftConfigured
                        ? 'Not connected · AppFolder'
                        : 'AppFolder · OAuth'}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Saves inside your sandboxed Microsoft OneDrive App Folder at{' '}
                  <code className="font-mono text-slate-800">
                    {DRIVE_FOLDER_NAME}/{DRIVE_WORKSPACE_FILE_NAME}
                  </code>
                  .
                </p>
                {allowStorageManagement && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={workspaceLocked || connectingStorage === 'onedrive'}
                      data-testid="connect-onedrive-btn"
                      onClick={() => void handleStorageAction('onedrive', 'connect')}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {connectingStorage === 'onedrive'
                        ? 'Connecting...'
                        : workspace?.storageConnected &&
                            activeStorageProvider === 'onedrive' &&
                            externalTokenStore.getOneDriveToken()
                          ? 'Sync OneDrive Now'
                          : 'Connect Microsoft OneDrive'}
                    </button>
                    {workspace?.storageConnected &&
                      activeStorageProvider === 'onedrive' &&
                      externalTokenStore.getOneDriveToken() && (
                        <button
                          type="button"
                          onClick={() => void handleStorageAction('onedrive', 'disconnect')}
                          className="h-9 px-3 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Disconnect
                        </button>
                      )}
                  </div>
                )}
              </div>

              {/* Dropbox */}
              <div
                className={`p-4 border rounded-xl space-y-3 ${
                  activeStorageProvider === 'dropbox'
                    ? 'border-blue-400 bg-blue-50/30'
                    : 'border-slate-200 bg-slate-50/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-900">Dropbox (App Folder)</span>
                  {workspace?.storageConnected &&
                  activeStorageProvider === 'dropbox' &&
                  externalTokenStore.getDropboxToken() ? (
                    <span className="text-xs font-medium text-emerald-700 inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>{externalTokenStore.getDropboxAccountEmail() || 'Connected'}</span>
                    </span>
                  ) : (
                    <span className="text-xs text-slate-500">Not connected · AppFolder</span>
                  )}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Syncs strictly inside your isolated Dropbox App Folder at{' '}
                  <code className="font-mono text-slate-800">
                    {DRIVE_FOLDER_NAME}/{DRIVE_WORKSPACE_FILE_NAME}
                  </code>
                  .
                </p>
                {allowStorageManagement && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={workspaceLocked || connectingStorage === 'dropbox'}
                      data-testid="connect-dropbox-btn"
                      onClick={() => void handleStorageAction('dropbox', 'connect')}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {connectingStorage === 'dropbox'
                        ? 'Connecting...'
                        : workspace?.storageConnected &&
                            activeStorageProvider === 'dropbox' &&
                            externalTokenStore.getDropboxToken()
                          ? 'Sync Dropbox Now'
                          : 'Connect Dropbox'}
                    </button>
                    {workspace?.storageConnected &&
                      activeStorageProvider === 'dropbox' &&
                      externalTokenStore.getDropboxToken() && (
                        <button
                          type="button"
                          onClick={() => void handleStorageAction('dropbox', 'disconnect')}
                          className="h-9 px-3 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Disconnect
                        </button>
                      )}
                  </div>
                )}
              </div>

              {/* Local Folder */}
              <div
                className={`p-4 border rounded-xl space-y-3 ${
                  activeStorageProvider === 'local-folder'
                    ? 'border-blue-400 bg-blue-50/30'
                    : 'border-slate-200 bg-slate-50/50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-900">
                    Local / Desktop Synced Folder
                  </span>
                  {workspace?.storageConnected &&
                  activeStorageProvider === 'local-folder' &&
                  isByosProviderConnected('local-folder') ? (
                    <span className="text-xs font-medium text-emerald-700 inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Connected</span>
                    </span>
                  ) : (
                    <span className="text-xs text-slate-500">Not connected · iCloud/Proton</span>
                  )}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Pick any local folder synced by iCloud Drive, Proton Drive, or Zoho WorkDrive.
                  Veylo automatically saves into{' '}
                  <code className="font-mono text-slate-800">
                    {DRIVE_FOLDER_NAME}/{DRIVE_WORKSPACE_FILE_NAME}
                  </code>
                  .
                </p>
                {allowStorageManagement && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={workspaceLocked || connectingStorage === 'local-folder'}
                      data-testid="connect-local-folder-btn"
                      onClick={() => void handleStorageAction('local-folder', 'connect')}
                      className="h-9 px-3.5 text-xs font-medium text-slate-900 bg-white border border-slate-300 hover:bg-slate-100 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Choose Local Synced Folder
                    </button>
                    {workspace?.storageConnected &&
                      activeStorageProvider === 'local-folder' &&
                      isByosProviderConnected('local-folder') && (
                        <button
                          type="button"
                          onClick={() => void handleStorageAction('local-folder', 'disconnect')}
                          className="h-9 px-3 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Disconnect
                        </button>
                      )}
                    {!workspaceLocked && (
                      <button
                        type="button"
                        onClick={handleExportFullBackup}
                        className="h-9 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Download JSON
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: BYOK AI & INTEGRATIONS */}
      {!workspaceLocked && currentTab === 'byok' && (
        <div className="space-y-6" role="tabpanel" aria-label="BYOK AI & Integrations">
          {/* Global AI Models & Speech-to-Text Routing */}
          <div
            data-testid="settings-ai-models-card"
            className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-blue-600" />
                  <span>BYOK AI Models &amp; Speech-to-Text Routing</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Configure models for AI Chat, Note/Email Paste, Photo OCR, Outreach Drafts, Quotes, and Voice Memo Speech-to-Text
                </p>
              </div>
              {aiSavedNotice && (
                <span className="text-xs font-medium text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-md border border-emerald-200">
                  {aiSavedNotice}
                </span>
              )}
            </div>

            {/* Explicit Workspace AI Opt-In & Data Sharing Toggle */}
            <div
              data-testid="settings-ai-enabled-card"
              className="p-4 border border-slate-200 bg-white rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-slate-900">
                  Enable BYOK AI Features &amp; CRM Data Sharing
                </p>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Off by default. Turning this on lets AI Copilot, Quote Builder, Deal Coach, and Brain Dump send selected prompts or CRM record context to your chosen AI provider. Turning it off blocks AI calls and immediately wipes your RAM session key.
                </p>
              </div>
              <label className="inline-flex items-center gap-2 shrink-0 cursor-pointer select-none">
                <input
                  type="checkbox"
                  data-testid="settings-ai-enabled-toggle"
                  disabled={workspaceLocked || togglingAi}
                  checked={Boolean(workspace?.aiEnabled)}
                  onChange={async (e) => {
                    if (isDemoMode) {
                      onRequireAuth?.('BYOK AI Features');
                      return;
                    }
                    const nextVal = e.target.checked;
                    setTogglingAi(true);
                    try {
                      if (!nextVal) {
                        clearByokKey();
                        setKeyDraft('');
                        setShowKeyPassword(false);
                      }
                      await actions.updateWorkspace({ aiEnabled: nextVal });
                      setAiSavedNotice(
                        nextVal
                          ? 'BYOK AI features enabled for this workspace.'
                          : 'BYOK AI disabled and session API key cleared.'
                      );
                      scheduleNoticeClear(() => setAiSavedNotice(null), 4000);
                    } finally {
                      setTogglingAi(false);
                    }
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600 cursor-pointer"
                />
                <span className="text-xs font-semibold text-slate-800">
                  {workspace?.aiEnabled ? 'Enabled' : 'Disabled'}
                </span>
              </label>
            </div>

            {/* Step 1: Provider Selector + Session Key + Fetch */}
            <div className="p-4 bg-slate-50/80 border border-slate-200 rounded-xl space-y-3.5">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
                {/* Provider Dropdown */}
                <div className="lg:col-span-5">
                  <label
                    htmlFor="settings-ai-provider-select"
                    className="block text-xs font-semibold text-slate-800 mb-1"
                  >
                    AI Provider
                  </label>
                  <select
                    id="settings-ai-provider-select"
                    data-testid="settings-ai-provider-select"
                    disabled={workspaceLocked || fetchingModels}
                    value={selectedProvider}
                    onChange={(e) => handleSelectProvider(e.target.value as AiProviderPresetId)}
                    className="w-full h-9 px-3 text-xs font-medium bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    <option value="gemini">Google Gemini (https://generativelanguage.googleapis.com)</option>
                    <option value="openai">OpenAI (ChatGPT) (https://api.openai.com/v1)</option>
                    <option value="groq">Groq (https://api.groq.com/openai/v1)</option>
                    <option value="openrouter">OpenRouter (https://openrouter.ai/api/v1)</option>
                    <option value="custom-api">Custom OpenAI-Compatible (reveals HTTPS Base URL)</option>
                  </select>
                </div>

                {/* Session API Key Input + Fetch Button */}
                <div className="lg:col-span-7">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label
                      htmlFor="settings-session-api-key"
                      className="block text-xs font-semibold text-slate-800"
                    >
                      Session API Key <span className="font-normal text-slate-500">(Browser RAM Only)</span>
                    </label>
                    {hasByokKey && (
                      <button
                        type="button"
                        data-testid="clear-byok-key-button"
                        onClick={() => {
                          clearByokKey();
                          setKeyDraft('');
                          setShowKeyPassword(false);
                          setFetchError(null);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-red-600 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Clear Key</span>
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="settings-session-api-key"
                        type={showKeyPassword ? 'text' : 'password'}
                        data-testid="byok-api-key-input"
                        autoComplete="off"
                        spellCheck={false}
                        disabled={workspaceLocked || fetchingModels}
                        value={keyDraft}
                        placeholder={AI_PROVIDER_PRESETS[selectedProvider]?.keyPlaceholder || 'Paste API key...'}
                        onChange={(e) => {
                          const val = e.target.value;
                          setKeyDraft(val);
                          const cleaned = val.trim();
                          const minLen = AI_PROVIDER_PRESETS[selectedProvider]?.keyMinLength || 20;
                          if (cleaned.length >= minLen && cleaned !== byokKey) {
                            handleFetchModels(cleaned);
                          }
                        }}
                        onPaste={(e) => {
                          const pasted = e.clipboardData.getData('text').trim();
                          const minLen = AI_PROVIDER_PRESETS[selectedProvider]?.keyMinLength || 20;
                          if (pasted.length >= minLen) {
                            setKeyDraft(pasted);
                            handleFetchModels(pasted);
                          }
                        }}
                        className="w-full h-9 pl-8 pr-8 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                      />
                      <button
                        type="button"
                        aria-label={showKeyPassword ? 'Hide API key' : 'Show API key'}
                        onClick={() => setShowKeyPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      >
                        {showKeyPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                    <button
                      type="button"
                      data-testid="fetch-models-button"
                      disabled={workspaceLocked || fetchingModels || !keyDraft.trim()}
                      onClick={() => handleFetchModels()}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer shadow-sm transition-colors"
                    >
                      {fetchingModels ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>Fetching...</span>
                        </>
                      ) : (
                        <>
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Fetch Available Models</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Optional HTTPS Base URL for Custom API */}
              {selectedProvider === 'custom-api' && (
                <div className="pt-1">
                  <label
                    htmlFor="settings-custom-endpoint-url"
                    className="block text-xs font-semibold text-slate-800 mb-1"
                  >
                    Custom HTTPS Base URL
                  </label>
                  <input
                    id="settings-custom-endpoint-url"
                    type="url"
                    data-testid="custom-endpoint-url-input"
                    disabled={workspaceLocked || fetchingModels}
                    value={customEndpointUrl}
                    onChange={(e) => {
                      setCustomEndpointUrl(e.target.value);
                      saveSelectedEndpointUrl(e.target.value, { isDemoMode });
                    }}
                    placeholder="https://your-custom-llm-host.example.com/v1"
                    className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Provide the base endpoint URL. Veylo will query /models for discovery and /chat/completions or /audio/transcriptions for routing.
                  </p>
                </div>
              )}

              {/* Status / Error Banner */}
              {fetchError ? (
                <div
                  data-testid="fetch-models-error-banner"
                  className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
                    <span>{fetchError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleFetchModels()}
                    className="px-2 py-1 text-[11px] font-medium text-red-800 bg-white border border-red-200 rounded hover:bg-red-50 cursor-pointer shrink-0"
                  >
                    Retry
                  </button>
                </div>
              ) : getCachedProviderModels(selectedProvider) ? (
                <div className="flex items-center gap-2 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 px-3 py-2 rounded-lg">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>
                    Live models active for {AI_PROVIDER_PRESETS[selectedProvider].label} (
                    {(getCachedProviderModels(selectedProvider)?.generalModels.length || 0) +
                      (getCachedProviderModels(selectedProvider)?.speechModels.length || 0)}{' '}
                    models discovered from API).
                  </span>
                </div>
              ) : (
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Active Provider: <strong className="text-slate-700">{AI_PROVIDER_PRESETS[selectedProvider].label}</strong>. Built-in presets are ready immediately below, or paste your session API key above to discover all live models from this provider. Keys live only in volatile RAM for this tab session.
                </p>
              )}
            </div>

            {/* Step 2: Dual Model Dropdowns */}
            {(() => {
              const currentPreset = AI_PROVIDER_PRESETS[selectedProvider] || AI_PROVIDER_PRESETS.gemini;
              const cached = getCachedProviderModels(selectedProvider);

              return (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="settings-general-ai-select"
                      className="block text-xs font-semibold text-slate-700 mb-1"
                    >
                      Default AI Model (Chat, Paste, Photo, Drafts, Quotes)
                    </label>
                    <select
                      id="settings-general-ai-select"
                      data-testid="settings-general-ai-select"
                      disabled={workspaceLocked || fetchingModels}
                      value={selectedGeneralModelId}
                      onChange={(e) => {
                        setSelectedGeneralModelId(e.target.value);
                        saveSelectedModelId(e.target.value, { isDemoMode });
                      }}
                      className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 disabled:opacity-60 cursor-pointer"
                    >
                      {cached && cached.generalModels.length > 0 && (
                        <optgroup label={`Live Fetched Models (${currentPreset.label})`}>
                          {cached.generalModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      <optgroup label={`Built-In Presets (${currentPreset.label})`}>
                        {currentPreset.builtInGeneralModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label} — {m.modelId}
                          </option>
                        ))}
                      </optgroup>
                      {aiCustomModels.filter((m) => m.capability !== 'speech').length > 0 && (
                        <optgroup label="Manually Added Custom Models">
                          {aiCustomModels
                            .filter((m) => m.capability !== 'speech')
                            .map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label} ({m.provider === 'custom-api' ? 'Custom API' : 'Gemini'}) — {m.modelId}
                              </option>
                            ))}
                        </optgroup>
                      )}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="settings-speech-ai-select"
                      className="block text-xs font-semibold text-slate-700 mb-1"
                    >
                      Speech-to-Text Model (Voice Memos)
                    </label>
                    <select
                      id="settings-speech-ai-select"
                      data-testid="settings-speech-ai-select"
                      disabled={workspaceLocked || fetchingModels}
                      value={selectedSpeechModelId}
                      onChange={(e) => {
                        setSelectedSpeechModelId(e.target.value);
                        saveSelectedSpeechModelId(e.target.value, { isDemoMode });
                      }}
                      className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 disabled:opacity-60 cursor-pointer"
                    >
                      {cached && cached.speechModels.length > 0 && (
                        <optgroup label={`Live Speech Models (${currentPreset.label})`}>
                          {cached.speechModels.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      <optgroup label={`Built-In Speech Presets (${currentPreset.label})`}>
                        {currentPreset.builtInSpeechModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label} — {m.modelId}
                          </option>
                        ))}
                      </optgroup>
                      {aiCustomModels.filter((m) => m.capability === 'speech').length > 0 && (
                        <optgroup label="Manually Added Speech Models">
                          {aiCustomModels
                            .filter((m) => m.capability === 'speech')
                            .map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label} ({m.provider === 'custom-api' ? 'Custom API' : 'Gemini'}) — {m.modelId}
                              </option>
                            ))}
                        </optgroup>
                      )}
                    </select>
                  </div>
                </div>
              );
            })()}

            {/* Step 3: Collapsible Advanced Manual Custom Model Option */}
            <div className="pt-1">
              <button
                type="button"
                data-testid="toggle-manual-custom-model"
                disabled={workspaceLocked}
                onClick={() => setShowManualCustomModel(!showManualCustomModel)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 hover:text-blue-600 bg-slate-50 hover:bg-slate-100 px-3 py-1.5 rounded-lg border border-slate-200 transition-colors cursor-pointer"
              >
                {showManualCustomModel ? (
                  <>
                    <ChevronUp className="w-3.5 h-3.5" />
                    <span>Hide Manual Custom Model Form</span>
                  </>
                ) : (
                  <>
                    <Plus className="w-3.5 h-3.5" />
                    <span>+ Add Custom Model Manually</span>
                  </>
                )}
              </button>
            </div>

            {showManualCustomModel && (
              <form
                data-testid="manual-custom-model-form"
                onSubmit={handleSaveCustomAiModel}
                className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3"
              >
                <p className="text-xs font-semibold text-slate-800">
                  Add Custom AI or Speech-to-Text Model
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  <input
                    type="text"
                    required
                    disabled={workspaceLocked}
                    value={aiLabelDraft}
                    onChange={(e) => setAiLabelDraft(e.target.value)}
                    placeholder="Display Name (e.g. Whisper Large)"
                    className="h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                  <input
                    type="text"
                    required
                    disabled={workspaceLocked}
                    value={aiModelIdDraft}
                    onChange={(e) => setAiModelIdDraft(e.target.value)}
                    placeholder="Model ID (e.g. whisper-large-v3)"
                    className="h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                  <select
                    value={aiProviderDraft}
                    disabled={workspaceLocked}
                    onChange={(e) => setAiProviderDraft(e.target.value as AiModelProvider)}
                    className="h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  >
                    <option value="custom-api">Custom OpenAI-Compatible API</option>
                    <option value="gemini">Gemini (@google/genai)</option>
                  </select>
                  <select
                    value={aiCapabilityDraft}
                    disabled={workspaceLocked}
                    onChange={(e) => setAiCapabilityDraft(e.target.value as AiModelCapability)}
                    className="h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  >
                    <option value="general">Chat, Paste, Photo &amp; Drafts</option>
                    <option value="speech">Speech-to-Text (Voice Memos)</option>
                  </select>
                </div>

                {aiProviderDraft === 'custom-api' && (
                  <input
                    type="url"
                    disabled={workspaceLocked}
                    value={aiEndpointDraft}
                    onChange={(e) => setAiEndpointDraft(e.target.value)}
                    placeholder="Optional HTTPS Base URL (e.g. https://api.groq.com/openai/v1)"
                    className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                )}

                {aiFormError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                    {aiFormError}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-slate-500">
                    Your BYOK API key lives in browser RAM for this tab session only and is never written to localStorage or Firestore.
                  </span>
                  <button
                    type="submit"
                    disabled={workspaceLocked}
                    className="h-9 px-3.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Save Model</span>
                  </button>
                </div>
              </form>
            )}

            {aiCustomModels.length > 0 && (
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                <div className="px-3.5 py-2 bg-slate-50/50 text-[11px] font-semibold text-slate-600">
                  Manually Saved Custom Models ({aiCustomModels.length})
                </div>
                {aiCustomModels.map((m) => (
                  <div key={m.id} className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900 truncate">
                        {m.label}{' '}
                        <span className="font-mono text-slate-500 font-normal">({m.modelId})</span>
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        {m.capability === 'speech' ? 'Speech-to-Text' : 'General AI'} ·{' '}
                        {m.provider === 'custom-api'
                          ? m.endpointUrl || 'Server CUSTOM_AI_API_URL'
                          : 'Gemini (@google/genai)'}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={workspaceLocked}
                      onClick={() => handleRemoveCustomAiModel(m.id)}
                      className="p-1.5 text-slate-400 hover:text-red-600 disabled:opacity-40 rounded-md cursor-pointer shrink-0"
                      title="Remove custom model"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Email Provider Adapters + WhatsApp */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
            {integrationError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                {integrationError}
              </div>
            )}

            {integrationNotice && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                {integrationNotice}
              </div>
            )}

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                  <Mail className="w-4 h-4 text-blue-600" />
                  <span>Email Sending &amp; Sync Provider</span>
                </h3>
                <span className="text-xs text-slate-500">Choose one provider</span>
              </div>

              <div
                role="radiogroup"
                aria-label="Select email provider"
                className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
              >
                {(
                  [
                    {
                      id: 'gmail',
                      label: 'Gmail',
                      status: googleInfo.connected
                        ? googleInfo.email || 'Connected'
                        : 'Google OAuth',
                    },
                    {
                      id: 'outlook',
                      label: 'Microsoft Outlook / 365',
                      status: outlookConnected
                        ? outlookEmailLabel || 'Connected'
                        : 'Microsoft OAuth',
                    },
                    {
                      id: 'smtp',
                      label: 'Zoho Mail / Custom SMTP',
                      status: existingSmtp?.host ? `${existingSmtp.host}` : 'SMTP Relay',
                    },
                  ] as Array<{ id: EmailProviderId; label: string; status: string }>
                ).map((opt) => {
                  const selected = activeEmailProvider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={workspaceLocked}
                      data-testid={`email-select-${opt.id}`}
                      onClick={() => {
                        if (isDemoMode) {
                          onRequireAuth?.('Email Provider Integration (Gmail / Outlook / SMTP)');
                          return;
                        }
                        onChangeEmailProvider?.(opt.id);
                      }}
                      className={`px-3 py-2.5 text-left border rounded-lg transition-colors cursor-pointer disabled:opacity-60 ${
                        selected
                          ? 'border-blue-600 bg-blue-50 text-blue-950'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <p className="text-xs font-semibold truncate">{opt.label}</p>
                      <p className="text-xs text-slate-500 mt-0.5 truncate">
                        {selected ? 'Active' : 'Select'} · {opt.status}
                      </p>
                    </button>
                  );
                })}
              </div>

              {activeEmailProvider === 'gmail' && (
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {googleInfo.connected
                      ? `Connected Gmail account: ${googleInfo.email || 'Google Workspace'}.`
                      : 'Connect your Google account for Gmail sending and contact thread sync.'}
                  </span>
                  {allowStorageManagement && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={workspaceLocked}
                        data-testid="connect-gmail-btn"
                        onClick={() => void handleGmailEmailAction('connect')}
                        className="h-8 px-3.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {googleInfo.connected ? 'Reconnect Google' : 'Connect with Google'}
                      </button>
                      {googleInfo.connected && (
                        <button
                          type="button"
                          onClick={() => void handleGmailEmailAction('disconnect')}
                          className="h-8 px-3 bg-white border border-red-200 text-red-700 hover:bg-red-50 font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Disconnect
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeEmailProvider === 'outlook' && (
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {outlookConnected
                      ? `Connected Outlook account: ${outlookEmailLabel || 'Microsoft 365'}.`
                      : 'Sign in with Microsoft 365 or Outlook.com to send emails and sync contact threads.'}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={workspaceLocked || connectingOutlook}
                      data-testid="connect-outlook-btn"
                      onClick={() => void handleOutlookConnect()}
                      className="h-8 px-3.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {connectingOutlook
                        ? 'Connecting...'
                        : outlookConnected
                          ? 'Reconnect Outlook'
                          : 'Connect with Microsoft'}
                    </button>
                    {outlookConnected && (
                      <button
                        type="button"
                        onClick={handleOutlookDisconnect}
                        className="h-8 px-3 bg-white border border-red-200 text-red-700 hover:bg-red-50 font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Disconnect
                      </button>
                    )}
                  </div>
                </div>
              )}

              {activeEmailProvider === 'smtp' && (
                <form
                  onSubmit={handleSaveSmtpInMemory}
                  className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">
                      Stateless SMTP Relay (App Password stays in memory only — never persisted)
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
                              : 'bg-white text-slate-700 border-slate-200'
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
                      className="h-9 px-2.5 bg-white border border-slate-200 rounded-md"
                    />
                    <select
                      value={smtpPort}
                      disabled={workspaceLocked}
                      onChange={(e) => setSmtpPort(Number(e.target.value) as 465 | 587 | 2525)}
                      className="h-9 px-2.5 bg-white border border-slate-200 rounded-md"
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
                      className="h-9 px-2.5 bg-white border border-slate-200 rounded-md"
                    />
                    <input
                      type="email"
                      disabled={workspaceLocked}
                      value={smtpFromEmail}
                      onChange={(e) => setSmtpFromEmail(e.target.value)}
                      placeholder="From Email (optional)"
                      className="h-9 px-2.5 bg-white border border-slate-200 rounded-md"
                    />
                    <input
                      type="text"
                      disabled={workspaceLocked}
                      value={smtpFromName}
                      onChange={(e) => setSmtpFromName(e.target.value)}
                      placeholder="From Display Name"
                      className="h-9 px-2.5 bg-white border border-slate-200 rounded-md"
                    />
                    <input
                      type="password"
                      required
                      disabled={workspaceLocked}
                      value={smtpAppPassword}
                      onChange={(e) => setSmtpAppPassword(e.target.value)}
                      placeholder="App Password (memory-only)"
                      className="h-9 px-2.5 bg-white border border-slate-200 rounded-md"
                    />
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={workspaceLocked}
                      className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Apply Session SMTP Config
                    </button>
                  </div>
                </form>
              )}
            </div>

            {/* WhatsApp Country Code */}
            <div className="pt-4 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                  <MessageCircle className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Zero-Fee WhatsApp Default Country Code</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Prepended automatically to contact numbers missing an international prefix when launching <span className="font-mono">wa.me</span>.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  maxLength={8}
                  disabled={workspaceLocked}
                  value={defaultCountryCode}
                  onChange={(e) => setDefaultCountryCode(e.target.value)}
                  placeholder="+1"
                  className="w-24 h-9 px-2.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
                <button
                  type="button"
                  disabled={workspaceLocked || savingCountryCode}
                  onClick={() => void handleSaveCountryCode()}
                  className="h-9 px-3.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {savingCountryCode ? 'Saving...' : 'Save Code'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: TEAM & ROLES */}
      {!workspaceLocked && currentTab === 'team' && (
        <div className="space-y-6" role="tabpanel" aria-label="Team & Roles">
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Team &amp; Roles — Invitations, Visibility &amp; Quotas
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Company Admins manage staff seats, visibility modes, and role assignments. Manage passes and extra seats in Pricing &amp; Billing.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {!allowTeamManagement && (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-md">
                    <Lock className="w-3.5 h-3.5" />
                    <span>Company Admin Only</span>
                  </span>
                )}
                {goBilling && (
                  <button
                    type="button"
                    data-testid="settings-team-open-billing-btn"
                    onClick={() => goBilling()}
                    className="h-9 px-3.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Open Pricing &amp; Billing
                  </button>
                )}
              </div>
            </div>

            {billingSummary && (
              <div
                data-testid="settings-team-seat-summary"
                className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <span className="font-mono tabular-nums font-semibold text-slate-900">
                  You (Owner) + {activeStaffCount} / {billingSummary.totalAllowedStaff} Staff
                  Invites Used
                </span>
                <span className="font-mono tabular-nums text-slate-600">
                  {pendingInvitesCount} pending · Pass: {billingSummary.planName}
                  {billingSummary.inGracePeriod
                    ? ` (Grace: ${billingSummary.graceDaysRemaining ?? 1}d left)`
                    : ''}
                </span>
              </div>
            )}

            {billingSummary && billingSummary.excessSeatsCount > 0 && (
              <div
                data-testid="settings-excess-seats-banner"
                className="p-4 bg-amber-50 border border-amber-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950"
              >
                <div className="space-y-0.5">
                  <p className="font-semibold font-mono tabular-nums">
                    Excess Staff Alert: {activeStaffCount} active members on a{' '}
                    {billingSummary.totalAllowedStaff}-seat pass ({billingSummary.excessSeatsCount}{' '}
                    over limit)
                  </p>
                  <p className="text-amber-900">
                    All existing team members, roles, and historical CRM records remain intact. New invitations are paused until you purchase Extra Seats or remove {billingSummary.excessSeatsCount}{' '}
                    {billingSummary.excessSeatsCount === 1 ? 'member' : 'members'}.
                  </p>
                </div>
                {goBilling && (
                  <button
                    type="button"
                    onClick={() => goBilling()}
                    className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Add Extra Seats
                  </button>
                )}
              </div>
            )}

            {allowTeamManagement ? (
              <div className="space-y-4">
                {/* Staff Visibility Mode Toggle */}
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-semibold text-slate-900">Staff Visibility Mode</p>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Control whether Company Staff view all company deals or only assigned deals.
                    </p>
                  </div>
                  <div className="inline-flex border border-slate-200 rounded-lg bg-white overflow-hidden shrink-0">
                    <button
                      type="button"
                      disabled={savingVisibility}
                      data-testid="visibility-mode-all"
                      onClick={() => void handleToggleStaffVisibility('all')}
                      className={`h-9 px-3 text-xs font-medium whitespace-nowrap cursor-pointer ${
                        (workspace?.staffVisibilityMode || 'all') === 'all'
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      All Company Deals
                    </button>
                    <button
                      type="button"
                      disabled={savingVisibility}
                      data-testid="visibility-mode-assigned"
                      onClick={() => void handleToggleStaffVisibility('assigned')}
                      className={`h-9 px-3 text-xs font-medium border-l border-slate-200 whitespace-nowrap cursor-pointer ${
                        workspace?.staffVisibilityMode === 'assigned'
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      Assigned Deals Only
                    </button>
                  </div>
                </div>

                {inviteError && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 flex flex-wrap items-center justify-between gap-2">
                    <span>{inviteError}</span>
                    {goBilling && (
                      <button
                        type="button"
                        onClick={() => goBilling()}
                        className="font-semibold underline shrink-0 cursor-pointer"
                      >
                        Add Seats in Billing
                      </button>
                    )}
                  </div>
                )}

                {inviteNotice && (
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                    {inviteNotice}
                  </div>
                )}

                {/* Team Invite Links & Codes */}
                {(() => {
                  const hasExcessSeats = Boolean(
                    billingSummary && billingSummary.excessSeatsCount > 0
                  );
                  const inviteInputDisabled = workspaceLocked || hasExcessSeats;
                  return (
                <div className="border border-slate-200 rounded-lg p-4 space-y-3">
                  <div>
                    <p className="text-xs font-semibold text-slate-900">
                      Team Invite Links &amp; Codes
                    </p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {workspaceLocked
                        ? 'Activate a pass to generate new invites. You can still revoke pending invites below.'
                        : hasExcessSeats
                          ? 'New invites are paused while active staff exceed your current pass seat limit. Existing staff keep full access.'
                          : 'Generate single-use 10-character invite codes for Company Staff members.'}
                    </p>
                  </div>
                  <form onSubmit={handleCreateInvite} className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="email"
                      required
                      disabled={inviteInputDisabled}
                      placeholder="staff.member@company.com"
                      value={inviteEmailDraft}
                      onChange={(e) => setInviteEmailDraft(e.target.value)}
                      className="flex-1 h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg disabled:opacity-60"
                    />
                    <button
                      type="submit"
                      disabled={inviteInputDisabled || invitingMember}
                      data-testid="settings-generate-invite-btn"
                      className="h-9 px-3.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>{invitingMember ? 'Generating...' : 'Generate Invite'}</span>
                    </button>
                  </form>

                  {inviteCodes.length > 0 && (
                    <div className="divide-y divide-slate-100 border-t border-slate-100 pt-2">
                      {inviteCodes.map((inv) => (
                        <div
                          key={inv.id}
                          className="py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-medium text-slate-900">{inv.email}</span>
                            <span className="mx-2 text-slate-300">·</span>
                            <span className="font-mono font-semibold text-slate-800">
                              {inv.code}
                            </span>
                            <span className="mx-2 text-slate-300">·</span>
                            <span
                              className={
                                inv.status === 'pending'
                                  ? 'text-blue-700 font-medium'
                                  : inv.status === 'accepted'
                                    ? 'text-emerald-700 font-medium'
                                    : 'text-slate-400 font-medium'
                              }
                            >
                              {inv.status}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {inv.status === 'pending' && (
                              <>
                                {!workspaceLocked && (
                                  <button
                                    type="button"
                                    onClick={() => void handleCopyInviteLink(inv)}
                                    className="h-8 px-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                                  >
                                    <Copy className="w-3 h-3" />
                                    <span>{copiedInviteId === inv.id ? 'Copied' : 'Copy Link'}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  data-testid={`revoke-invite-${inv.id}`}
                                  onClick={() => void actions.revokeStaffInvite(inv.id)}
                                  className="h-8 px-2.5 bg-red-50 hover:bg-red-100 text-red-700 font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  Revoke
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                  );
                })()}

                {/* Add Rep Directory Entry */}
                <form
                  onSubmit={handleAddMember}
                  className="grid grid-cols-1 sm:grid-cols-5 gap-2.5 bg-slate-50 border border-slate-200 rounded-lg p-3"
                >
                  <input
                    type="text"
                    required
                    disabled={workspaceLocked}
                    placeholder="Full Name"
                    value={memberName}
                    onChange={(e) => setMemberName(e.target.value)}
                    className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg disabled:opacity-60"
                  />
                  <input
                    type="email"
                    required
                    disabled={workspaceLocked}
                    placeholder="Email"
                    value={memberEmail}
                    onChange={(e) => setMemberEmail(e.target.value)}
                    className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg disabled:opacity-60"
                  />
                  <select
                    value={memberRole}
                    disabled={workspaceLocked}
                    onChange={(e) => setMemberRole(e.target.value as TeamRole)}
                    className="h-9 px-2.5 text-sm bg-white border border-slate-200 rounded-lg disabled:opacity-60"
                  >
                    {TEAM_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={0}
                    step={getCurrencyStep(currency)}
                    disabled={workspaceLocked}
                    placeholder={`Quota (${getCurrencyPlaceholder(currency)})`}
                    value={memberQuota}
                    onChange={(e) => setMemberQuota(e.target.value)}
                    className="h-9 px-3 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={workspaceLocked}
                    data-testid="settings-add-member-btn"
                    className="h-9 px-3 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium rounded-lg inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Rep</span>
                  </button>
                </form>
              </div>
            ) : (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                Team invitations, staff visibility controls, role changes, and member removals are restricted to Company Admins.
              </div>
            )}

            {/* Team Members List (Removals stay unlocked for downgrade compliance) */}
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl px-4">
              {teamMembers.length === 0 ? (
                <p className="py-6 text-center text-xs text-slate-500">
                  No additional team members added yet.
                </p>
              ) : (
                teamMembers.map((m) => (
                  <div key={m.id} className="py-3 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 truncate">{m.name}</p>
                      <p className="text-xs text-slate-500 truncate">
                        {m.email} · {m.role}
                        {m.revokedAt ? ' · Revoked' : !m.active ? ' · Paused' : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-4 shrink-0">
                      <span className="text-sm font-mono tabular-nums font-medium text-slate-800">
                        {formatCurrency(m.monthlyQuota, currency)}/mo
                      </span>
                      {allowTeamManagement ? (
                        <>
                          <button
                            type="button"
                            disabled={workspaceLocked}
                            onClick={() => actions.updateTeamMember(m.id, { active: !m.active })}
                            className={`text-xs font-medium cursor-pointer disabled:opacity-50 ${
                              m.active ? 'text-emerald-700' : 'text-slate-400'
                            }`}
                          >
                            {m.active ? 'Active' : 'Paused'}
                          </button>
                          {m.role !== 'Owner' && (
                            <button
                              type="button"
                              data-testid={`remove-team-member-${m.id}`}
                              onClick={() => actions.deleteTeamMember(m.id)}
                              aria-label={`Remove ${m.name}`}
                              className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </>
                      ) : (
                        <span
                          className={`text-xs font-medium ${
                            m.active ? 'text-emerald-700' : 'text-slate-400'
                          }`}
                        >
                          {m.active ? 'Active' : 'Paused'}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {!isDemoMode && allowTeamManagement && !workspaceLocked && (
              <div
                data-testid="settings-transfer-ownership-card"
                className="border border-amber-200 bg-amber-50/40 rounded-xl p-4 sm:p-5 space-y-3"
              >
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 font-display">
                    Transfer Workspace Ownership
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Promote an active verified Company Staff member to become the primary Company Admin. Your account will switch to Company Staff immediately.
                  </p>
                </div>

                {transferError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                    {transferError}
                  </div>
                )}

                {transferNotice && (
                  <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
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
                      <p className="text-xs text-slate-500">
                        No active verified Company Staff members are available for ownership transfer yet. Invite a staff member first.
                      </p>
                    );
                  }
                  return (
                    <div className="divide-y divide-amber-200/60 border border-amber-200/80 bg-white rounded-lg px-3.5">
                      {eligibleStaff.map((member) => (
                        <div
                          key={member.uid}
                          className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-slate-900 truncate">
                              {member.displayName}
                            </p>
                            <p className="text-xs text-slate-500 truncate">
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
                            className="h-8 px-3 text-xs font-semibold text-amber-950 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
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
        </div>
      )}

      {/* TAB 5: SECURITY & AUDIT LOG (or SECURITY & ACCOUNT DELETION when locked) */}
      {currentTab === 'security' && (
        <div
          className="space-y-6"
          role="tabpanel"
          aria-label={workspaceLocked ? 'Security & Account Deletion' : 'Security & Audit Log'}
        >
          {/* Quick Tour & Isolation Summary */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-700" />
                <span>Workspace Security &amp; Tenant Isolation</span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                All records and OAuth/SMTP secrets are strictly scoped to your organization ID. Tokens never leave session memory or server secrets.
              </p>
            </div>
            {!workspaceLocked && onReplayWalkthrough && (
              <button
                type="button"
                data-testid="settings-replay-walkthrough"
                onClick={onReplayWalkthrough}
                className="h-9 px-3.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <HelpCircle className="w-3.5 h-3.5" />
                <span>Replay Quick Tour</span>
              </button>
            )}
          </div>

          {/* Privacy Notice, Data Flow & UK Data Rights */}
          <div
            data-testid="settings-privacy-notice-card"
            className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-3"
          >
            <div>
              <h2 className="text-base font-semibold text-slate-900 font-display">
                Privacy, Data Flow &amp; Data Rights Notice
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Transparent summary of where CRM, file, and AI data live across your browser, Firebase, and connected BYOS storage.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-slate-700">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                <p className="font-semibold text-slate-900">Strict Identity &amp; License Metadata</p>
                <p className="text-slate-600 leading-relaxed">
                  Authentication runs via Firebase Auth. Firebase Firestore stores strictly lightweight account identity, workspace membership, and billing entitlements—never CRM leads, contacts, deals, quotes, or private backups. Offline edits queue locally in IndexedDB (<code className="font-mono">kestrel_crm_byos_v1</code>).
                </p>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                <p className="font-semibold text-slate-900">Customer-Controlled Partitioned BYOS</p>
                <p className="text-slate-600 leading-relaxed">
                  All CRM records and attachments persist exclusively inside your chosen Google Drive (<code className="font-mono">drive.file</code>), OneDrive App Folder, Dropbox App Folder, or Local Folder as partitioned JSON chunks (<code className="font-mono">500 records / 512 KB</code>) with journaled recovery.
                </p>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                <p className="font-semibold text-slate-900">BYOK AI Keys &amp; Data Sharing</p>
                <p className="text-slate-600 leading-relaxed">
                  AI API keys exist strictly in browser RAM for your active tab and are never stored in Firestore or localStorage. CRM data is only sent to your chosen AI provider when AI features are explicitly enabled.
                </p>
              </div>
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                <p className="font-semibold text-slate-900">Retention, Export &amp; Erasure</p>
                <p className="text-slate-600 leading-relaxed">
                  Trashed CRM records purge automatically after {TRASH_RETENTION_DAYS} days. You may export a full JSON archive anytime or permanently erase workspace records and your login account below. Formal UK GDPR compliance also requires your organization privacy policy and ICO registration where applicable.
                </p>
              </div>
            </div>
          </div>

          {/* Account Deletion inside Security & Account Deletion */}
          {allowWorkspaceDeletion && onDeleteWorkspace && (
            <div
              data-testid="settings-danger-zone"
              className="bg-white border border-red-200 rounded-xl p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-base font-semibold text-red-900 font-display">
                    Danger Zone · Delete Workspace &amp; Account Data
                  </h2>
                  <p className="text-xs text-red-700 mt-0.5">
                    Permanently deletes workspace collections, BYOS tokens, local IndexedDB cache, and session credentials. Type{' '}
                    <span className="font-mono font-semibold">DELETE</span> to confirm.
                  </p>
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-red-900 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="settings-delete-full-account-checkbox"
                  checked={deleteFullAccount}
                  onChange={(e) => setDeleteFullAccount(e.target.checked)}
                  className="mt-0.5 rounded border-red-300 text-red-600 focus:ring-red-500"
                />
                <span>
                  Also permanently delete my Firebase login account and user profile (right to erasure).
                </span>
              </label>
              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="Type DELETE to confirm"
                  className="h-9 px-3 text-xs bg-white border border-red-200 rounded-lg w-full sm:w-48 focus:outline-none focus:border-red-500"
                />
                <button
                  type="button"
                  data-testid="settings-delete-workspace-btn"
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

          {/* Tamper-Proof Organization Audit Log */}
          {!workspaceLocked && (
          <div
            data-testid="settings-audit-log-card"
            className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                  <FileClock className="w-4 h-4 text-indigo-600" />
                  <span>Tamper-Proof Security &amp; Audit Log</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Append-only organization audit log covering team changes, CRM mutations, pass activations, and storage updates.
                </p>
              </div>
              <span className="text-xs font-mono tabular-nums font-medium text-slate-600">
                {filteredAuditLogs.length} matching events
              </span>
            </div>

            {!allowAuditLogViewing ? (
              <div
                data-testid="audit-log-restricted"
                className="p-6 bg-slate-50 border border-slate-200 rounded-xl text-center space-y-1.5"
              >
                <Lock className="w-5 h-5 text-slate-400 mx-auto" />
                <p className="text-xs font-semibold text-slate-800">Company Admin Access Required</p>
                <p className="text-xs text-slate-500">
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
                      className="w-full h-9 pl-9 pr-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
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
                    className="h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg sm:w-56"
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
                  <div className="p-8 border border-dashed border-slate-200 rounded-xl text-center space-y-1">
                    <History className="w-6 h-6 text-slate-400 mx-auto" />
                    <p className="text-xs font-medium text-slate-700">
                      No matching audit events found
                    </p>
                    <p className="text-xs text-slate-400">
                      Team changes, CRM mutations, pass activations, and integration updates appear here permanently.
                    </p>
                  </div>
                ) : (
                  <div className="border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                    {pagedAuditLogs.map((log) => (
                      <div
                        key={log.id}
                        className="p-3.5 hover:bg-slate-50/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-mono font-semibold text-slate-900">
                              {log.action.replace(/_/g, ' ')}
                            </span>
                            <span className="text-slate-300" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-medium text-slate-800 truncate">
                              {log.entityName}
                            </span>
                          </div>
                          <p className="text-xs text-slate-500 truncate">
                            By <span className="font-medium text-slate-700">{log.actorName}</span>{' '}
                            ({log.actorEmail})
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 shrink-0 text-xs text-slate-500 font-mono tabular-nums">
                          {log.metadata && Object.keys(log.metadata).length > 0 && (
                            <span className="text-slate-600 hidden md:inline">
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
                  <div className="flex items-center gap-2 text-xs text-slate-600 font-mono tabular-nums">
                    <button
                      type="button"
                      disabled={safeAuditPage <= 1}
                      onClick={() => setAuditPage((p) => Math.max(1, p - 1))}
                      className="h-8 px-3 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 rounded-md cursor-pointer"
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
                      className="h-8 px-3 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 rounded-md cursor-pointer"
                    >
                      Next
                    </button>
                  </div>

                  {onLoadMoreAuditLogs && !isDemoMode && (
                    <button
                      type="button"
                      onClick={onLoadMoreAuditLogs}
                      className="h-8 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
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
          className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 font-display flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-slate-600" />
                <span>Recycle Bin ({TRASH_RETENTION_DAYS}-Day Soft Delete)</span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                Deleted Contacts, Companies, Deals, Tasks, and Quotes remain recoverable for{' '}
                {TRASH_RETENTION_DAYS} days before permanent auto-purge.
              </p>
            </div>
            <button
              type="button"
              disabled={workspaceLocked || trashedItems.length === 0 || emptyingTrash}
              onClick={() => setConfirmEmptyTrashOpen(true)}
              className="h-9 px-3 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-auto"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Empty Recycle Bin</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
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
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {visibleTrash.length === 0 ? (
            <div className="p-8 border border-dashed border-slate-200 rounded-xl text-center space-y-1">
              <Trash2 className="w-6 h-6 text-slate-400 mx-auto" />
              <p className="text-xs font-medium text-slate-700">Recycle Bin is empty</p>
              <p className="text-xs text-slate-400">
                Records moved to Trash appear here with a 30-day countdown before automatic removal.
              </p>
            </div>
          ) : (
            <div className="border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
              {visibleTrash.map((item) => {
                const rowKey = `${item.kind}:${item.id}`;
                const busy = trashBusyKey === rowKey;
                const daysLeft = getDaysRemainingInTrash(item.deletedAt);
                return (
                  <div
                    key={rowKey}
                    className="p-3.5 hover:bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-slate-600 font-medium">
                          {item.kindLabel}
                        </span>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <p className="font-medium text-slate-900 truncate">{item.label}</p>
                      </div>
                      <p className="text-xs text-slate-500 truncate">{item.subtitle}</p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        Deleted {new Date(item.deletedAt).toLocaleDateString()} ·{' '}
                        <span className={daysLeft <= 5 ? 'text-red-600 font-semibold' : 'text-slate-700'}>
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
                        className="h-8 px-2.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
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
                        className="h-8 px-2.5 text-xs font-medium text-red-700 hover:bg-red-50 border border-slate-200 hover:border-red-200 rounded-md cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-slate-900/45"
            onClick={() => setConfirmPermanentDelete(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 font-display">
                Delete Record Permanently?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 space-y-2">
              <p>
                This will permanently erase{' '}
                <span className="font-semibold text-slate-900">{confirmPermanentDelete.label}</span>.
                This action cannot be undone.
              </p>
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmPermanentDelete(null)}
                className="h-8 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg bg-white cursor-pointer"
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
          </div>
        </div>
      )}

      {/* Empty Entire Recycle Bin Confirmation Modal */}
      {confirmEmptyTrashOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-slate-900/45"
            onClick={() => setConfirmEmptyTrashOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 font-display">
                Empty Recycle Bin?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 space-y-2">
              <p>
                All trashed Contacts, Companies, Deals, Tasks, and Quotes will be permanently purged.
                This cannot be undone.
              </p>
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmEmptyTrashOpen(false)}
                className="h-8 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg bg-white cursor-pointer"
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
          </div>
        </div>
      )}

      {/* Company Admin Ownership Transfer Confirmation Modal */}
      {transferCandidate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-slate-900/45"
            onClick={() => {
              if (!transferringOwnership) setTransferCandidate(null);
            }}
            aria-hidden="true"
          />
          <div className="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-md bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 font-display">
                Transfer Workspace Ownership?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 space-y-3">
              <p>
                You are transferring full Company Admin ownership of{' '}
                <span className="font-semibold text-slate-900">{workspace?.name || 'this workspace'}</span>{' '}
                to{' '}
                <span className="font-semibold text-slate-900">
                  {transferCandidate.displayName} ({transferCandidate.email})
                </span>
                .
              </p>
              <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
                Once confirmed, your account becomes Company Staff immediately and only the new owner can manage billing, team seats, or reverse this transfer.
              </p>
              <div>
                <label
                  htmlFor="transfer-ownership-confirm-input"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Type <span className="font-mono font-bold text-slate-900">TRANSFER</span> to confirm
                </label>
                <input
                  id="transfer-ownership-confirm-input"
                  type="text"
                  data-testid="transfer-ownership-confirm-input"
                  value={transferConfirmText}
                  onChange={(e) => setTransferConfirmText(e.target.value)}
                  placeholder="TRANSFER"
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900"
                />
              </div>
              {transferError && (
                <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                  {transferError}
                </div>
              )}
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={transferringOwnership}
                onClick={() => setTransferCandidate(null)}
                className="h-8 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg bg-white cursor-pointer"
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
                className="h-8 px-3.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                {transferringOwnership ? 'Transferring...' : 'Confirm Transfer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
