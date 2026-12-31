import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Database, HardDrive, Kanban, LayoutDashboard, Lock, Megaphone, Menu, RefreshCw, Sparkles, Users, X } from 'lucide-react';
import {
  AuthViewMode,
  buildAuthUrl,
  buildLiveDemoUrl,
  buildWorkspaceExitAuthUrl,
  isDirectDemoLocation,
  parseAuthRouteFromLocation,
} from '../lib/authRouting';
import { AccessibleDialog } from './AccessibleDialog';
import { BackgroundJobsTray } from './BackgroundJobsTray';
import { DashboardView } from './DashboardView';
import { OnboardingSetupModal, OnboardingSetupResult } from './OnboardingSetupModal';
import { OnboardingWalkthroughModal } from './OnboardingWalkthroughModal';
import type { SelectedRecord } from './RecordDetailDrawer';
import {
  ActivityModal,
  CompanyModal,
  ContactModal,
  DealModal,
} from './RecordModals';
import { ConflictResolutionDrawer } from './ConflictResolutionDrawer';
import { Sidebar } from './Sidebar';
import { SupportTallyWidget } from './SupportTallyWidget';
import { TopBar } from './TopBar';
import type { SettingsTabId } from './SettingsView';
import { WorkspaceSkeleton } from './WorkspaceSkeleton';
import { useBackgroundJobs } from '../hooks/useBackgroundJobs';
import { CrmActions, hasPendingOAuthRedirect, useCrmData } from '../hooks/useCrmData';
import { usePerformanceMonitor } from '../hooks/usePerformanceMonitor';
import { canOperateMasterConsole } from '../lib/adminConfig';
import { filterVisibleFileLinksForCaller } from '../lib/byosAttachmentPolicy';
import { canManageTeam } from '../lib/rbac';
import { fetchAiStatus } from '../lib/aiJobClient';
import { listEmailSenders } from '../lib/emailSendersClient';
import { DRIVE_FOLDER_NAME, DRIVE_WORKSPACE_FILE_NAME } from '../lib/storageProviders';
import { downloadWorkspaceBackup } from '../utils/backup';
import { convertToBaseCurrency, roundCurrencyAmount } from '../utils/currency';
import { resolveEffectiveDealStatus } from '../utils/dashboardMetrics';
import { lazyWithRetry } from '../utils/lazyWithRetry';
import {
  Company,
  Contact,
  DEFAULT_CUSTOM_FIELDS,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  EmailSenderAccountPublic,
  InterfaceMode,
  NavSection,
  StorageProviderId,
} from '../types/crm';

const SimpleWorkspaceView = lazyWithRetry(() =>
  import('./SimpleWorkspaceView').then((m) => ({ default: m.SimpleWorkspaceView }))
);
const PipelineView = lazyWithRetry(() =>
  import('./PipelineView').then((m) => ({ default: m.PipelineView }))
);
const ContactsView = lazyWithRetry(() =>
  import('./ContactsView').then((m) => ({ default: m.ContactsView }))
);
const CompaniesView = lazyWithRetry(() =>
  import('./CompaniesView').then((m) => ({ default: m.CompaniesView }))
);
const QuotesView = lazyWithRetry(() =>
  import('./QuotesView').then((m) => ({ default: m.QuotesView }))
);
const ActivitiesView = lazyWithRetry(() =>
  import('./ActivitiesView').then((m) => ({ default: m.ActivitiesView }))
);
const OutreachView = lazyWithRetry(() =>
  import('./OutreachView').then((m) => ({ default: m.OutreachView }))
);
const WhatsAppOutreachView = lazyWithRetry(() =>
  import('./WhatsAppOutreachView').then((m) => ({ default: m.WhatsAppOutreachView }))
);
const CampaignsView = lazyWithRetry(() =>
  import('./CampaignsView').then((m) => ({ default: m.CampaignsView }))
);
const SchedulerView = lazyWithRetry(() =>
  import('./SchedulerView').then((m) => ({ default: m.SchedulerView }))
);
const FilesView = lazyWithRetry(() =>
  import('./FilesView').then((m) => ({ default: m.FilesView }))
);
const HistoryView = lazyWithRetry(() =>
  import('./HistoryView').then((m) => ({ default: m.HistoryView }))
);
const TeamHubView = lazyWithRetry(() =>
  import('./TeamHubView').then((m) => ({ default: m.TeamHubView }))
);
const PricingBillingView = lazyWithRetry(() =>
  import('./PricingBillingView').then((m) => ({ default: m.PricingBillingView }))
);
const FeedbackView = lazyWithRetry(() =>
  import('./FeedbackView').then((m) => ({ default: m.FeedbackView }))
);
const SettingsView = lazyWithRetry(() =>
  import('./SettingsView').then((m) => ({ default: m.SettingsView }))
);
const RecordDetailDrawer = lazyWithRetry(() =>
  import('./RecordDetailDrawer').then((m) => ({ default: m.RecordDetailDrawer }))
);
const AiCopilotModal = lazyWithRetry(() =>
  import('./AiCopilotModal').then((m) => ({ default: m.AiCopilotModal }))
);
const VeyloAiWorkspaceView = lazyWithRetry(() =>
  import('./VeyloAiWorkspaceView').then((m) => ({ default: m.VeyloAiWorkspaceView }))
);
const CommandPaletteModal = lazyWithRetry(() =>
  import('./CommandPaletteModal').then((m) => ({ default: m.CommandPaletteModal }))
);
const AuthPortal = lazyWithRetry(() =>
  import('./AuthPortal').then((m) => ({ default: m.AuthPortal }))
);
const UpgradeModal = lazyWithRetry(() =>
  import('./UpgradeModal').then((m) => ({ default: m.UpgradeModal }))
);

function checkDirectDemoUrl(): boolean {
  if (typeof window === 'undefined') return false;
  return isDirectDemoLocation(window.location.pathname, window.location.search);
}

function parseCurrentAuthRoute(): AuthViewMode | null {
  if (typeof window === 'undefined') return null;
  return parseAuthRouteFromLocation(
    window.location.pathname,
    window.location.search,
    window.location.hash
  );
}

function ViewSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="studio-card h-24 p-5" />
        ))}
      </div>
      <div className="studio-card h-64 p-5" />
    </div>
  );
}

type ActiveModal =
  | { kind: 'contact'; editing?: Contact | null; baseRevision?: number }
  | { kind: 'company'; editing?: Company | null; baseRevision?: number }
  | {
      kind: 'deal';
      editing?: Deal | null;
      baseRevision?: number;
      defaultContactId?: string;
      defaultCompanyId?: string;
      defaultPipelineId?: string;
    }
  | { kind: 'activity'; defaultContactId?: string; defaultCompanyId?: string; defaultDealId?: string }
  | null;

const SIMPLE_ALLOWED_SECTIONS: NavSection[] = [
  'dashboard',
  'veylo-ai',
  'pipeline',
  'contacts',
  'companies',
  'quotes',
  'activities',
  'outreach',
  'campaigns',
  'team-overview',
  'team-members',
  'team-roles',
  'team-collaboration',
  'team-performance',
  'billing',
  'feedback',
  'settings',
];

const VALID_NAV_SECTIONS: ReadonlySet<NavSection> = new Set([
  'dashboard',
  'veylo-ai',
  'pipeline',
  'contacts',
  'companies',
  'quotes',
  'activities',
  'outreach',
  'campaigns',
  'scheduler',
  'files',
  'history',
  'team-overview',
  'team-members',
  'team-roles',
  'team-collaboration',
  'team-performance',
  'billing',
  'feedback',
  'settings',
]);

function isLegacyRemovedSectionLocation(): boolean {
  if (typeof window === 'undefined') return false;
  const normalizedPath = window.location.pathname.replace(/\/+$/, '').toLowerCase();
  if (normalizedPath === '/automations' || normalizedPath === '/reports') return true;
  const params = new URLSearchParams(window.location.search);
  const querySection = (params.get('section') || '').toLowerCase();
  if (querySection === 'automations' || querySection === 'reports') return true;
  const hashClean = window.location.hash.replace(/^#\/?/, '').toLowerCase();
  if (hashClean === 'automations' || hashClean === 'reports') return true;
  return false;
}

function parseSectionFromLocation(): NavSection | null {
  if (typeof window === 'undefined') return null;
  if (isLegacyRemovedSectionLocation()) return 'dashboard';
  const params = new URLSearchParams(window.location.search);
  const queryRaw = params.get('section');
  if (queryRaw === 'team-settings') return 'team-overview';
  const querySec = queryRaw as NavSection | null;
  if (querySec && VALID_NAV_SECTIONS.has(querySec)) return querySec;
  const hashRaw = window.location.hash.replace(/^#\/?/, '');
  if (hashRaw === 'team-settings') return 'team-overview';
  const hashClean = hashRaw as NavSection;
  if (hashClean && VALID_NAV_SECTIONS.has(hashClean)) return hashClean;
  return null;
}

export function CrmWorkspace() {
  usePerformanceMonitor('CrmWorkspace');
  const [demoEntryActive, setDemoEntryActive] = useState<boolean>(() => checkDirectDemoUrl());
  const demoSignOutTriggeredRef = useRef(false);
  const [authPortalMode, setAuthPortalMode] = useState<AuthViewMode | null>(() =>
    parseCurrentAuthRoute()
  );
  const [demoLockFeature, setDemoLockFeature] = useState<string | null>(null);

  const {
    user,
    needsEmailVerification,
    authReady,
    authError,
    oauthRedirectCompleted,
    loadingData,
    workspace,
    pendingInviteCode,
    pendingPlatformInviteCode,
    platformOperatorRole,
    inviteError,
    inviteNotice,
    companies,
    contacts,
    deals,
    activities,
    campaigns,
    quotes,
    bookingLinks,
    teamMembers,
    workspaceMembers,
    inviteCodes,
    payments,
    activeStaffCount,
    pendingInvitesCount,
    billingSummary,
    auditLogs,
    trashedRecords,
    pageLimits,
    accessContext,
    activeStorageProvider,
    activeEmailProvider,
    syncStatus,
    syncTarget,
    hasUnsyncedChanges,
    byosSyncPaused,
    byosSyncPausedReason,
    retryingByosSync,
    pullingFromDrive,
    conflictCopies,
    pendingSyncCount,
    storageQuotaWarning,
    localCacheError,
    migrationState,
    crmHistoryEvents,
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
    effectivePermissions,
    canPerformPermission,
    actions,
  } = useCrmData({ isDemoMode: demoEntryActive });
  const [conflictDrawerOpen, setConflictDrawerOpen] = useState(false);
  const [saveToast, setSaveToast] = useState<{
    message: string;
    tone: 'success' | 'error';
  } | null>(null);
  const saveToastTimerRef = useRef<number | null>(null);

  const showSaveToast = useCallback(
    (message: string, tone: 'success' | 'error' = 'success') => {
      if (saveToastTimerRef.current !== null) {
        window.clearTimeout(saveToastTimerRef.current);
      }
      setSaveToast({ message, tone });
      saveToastTimerRef.current = window.setTimeout(() => {
        setSaveToast(null);
        saveToastTimerRef.current = null;
      }, 3200);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (saveToastTimerRef.current !== null) {
        window.clearTimeout(saveToastTimerRef.current);
      }
    };
  }, []);

  const isAuthenticatedLive = Boolean(!demoEntryActive && user && !needsEmailVerification);
  const isHydrating = Boolean(
    isAuthenticatedLive &&
      (loadingData ||
        (!workspace && !syncUiState.restoreError && syncUiState.postgresAvailable))
  );
  const hydrationError = isAuthenticatedLive
    ? syncUiState.restoreError ||
      (!syncUiState.postgresAvailable ? 'Unable to reach PostgreSQL database.' : null)
    : null;

  const backgroundJobs = useBackgroundJobs({
    actions,
    companies,
    contacts,
    campaigns,
    isDemoMode: demoEntryActive,
  });

  const isPassLocked = Boolean(
    !demoEntryActive &&
      user &&
      !needsEmailVerification &&
      workspace &&
      workspace.suspended !== true &&
      !canOperateMasterConsole(platformOperatorRole) &&
      !billingSummary.isPlanActive
  );

  const [activeSection, setActiveSection] = useState<NavSection>(
    () => parseSectionFromLocation() || 'dashboard'
  );
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('general');
  const [staffOnboardingDoneKey, setStaffOnboardingDoneKey] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage.getItem('veylo_staff_onboarding_done');
    } catch {
      return null;
    }
  });
  const [staffByosNudgeDismissed, setStaffByosNudgeDismissed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem('veylo_staff_byos_nudge_dismissed') === '1';
    } catch {
      return false;
    }
  });
  const [emailSenders, setEmailSenders] = useState<EmailSenderAccountPublic[]>([]);

  const refreshEmailSenders = useCallback(async () => {
    if (demoEntryActive || !user || needsEmailVerification || !workspace?.id) {
      setEmailSenders([]);
      return;
    }
    try {
      const rows = await listEmailSenders(workspace.id);
      setEmailSenders(rows);
    } catch {
      // Keep previous list if offline
    }
  }, [demoEntryActive, user, needsEmailVerification, workspace?.id]);

  useEffect(() => {
    void refreshEmailSenders();
  }, [refreshEmailSenders]);
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    try {
      const stored = window.localStorage.getItem('veylo_dark_mode');
      if (stored !== null) return stored === '1';
      return Boolean(
        window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      );
    } catch {
      return true;
    }
  });
  const isInitialThemeMountRef = useRef(true);
  const themeTransitionTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const root = document.documentElement;
      const shouldTransition =
        !isInitialThemeMountRef.current &&
        !(
          window.matchMedia &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches
        );

      if (shouldTransition) {
        if (themeTransitionTimerRef.current !== null) {
          window.clearTimeout(themeTransitionTimerRef.current);
        }
        root.classList.add('theme-transitioning');
        themeTransitionTimerRef.current = window.setTimeout(() => {
          root.classList.remove('theme-transitioning');
          themeTransitionTimerRef.current = null;
        }, 220);
      }

      window.localStorage.setItem('veylo_dark_mode', isDarkMode ? '1' : '0');
      if (isDarkMode) {
        root.classList.add('dark');
        root.classList.remove('light');
        root.setAttribute('data-theme', 'dark');
        root.style.colorScheme = 'dark';
      } else {
        root.classList.remove('dark');
        root.classList.add('light');
        root.setAttribute('data-theme', 'light');
        root.style.colorScheme = 'light';
      }

      const themeMeta = document.getElementById('veylo-theme-color');
      if (themeMeta) {
        themeMeta.setAttribute('content', isDarkMode ? '#090D16' : '#F8FAFC');
      }
      isInitialThemeMountRef.current = false;
    } catch {
      // ignore storage errors
    }
    return () => {
      if (themeTransitionTimerRef.current !== null) {
        window.clearTimeout(themeTransitionTimerRef.current);
        themeTransitionTimerRef.current = null;
      }
    };
  }, [isDarkMode]);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<SelectedRecord>(null);
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [aiCopilotOpen, setAiCopilotOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [quoteDealIdToCreate, setQuoteDealIdToCreate] = useState<string | null>(null);
  const [pendingBookingSnippet, setPendingBookingSnippet] = useState<string | null>(null);
  const [backupToast, setBackupToast] = useState<string | null>(null);
  const [permissionDeniedNotice, setPermissionDeniedNotice] = useState<string | null>(null);
  const [walkthroughOpen, setWalkthroughOpen] = useState(false);
  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);
  const [signingOutDiscard, setSigningOutDiscard] = useState(false);
  const [driveConfirmOpen, setDriveConfirmOpen] = useState(false);
  const driveConfirmResolverRef = useRef<((confirmed: boolean) => void) | null>(null);
  const [upgradeModalOpen, setUpgradeModalOpen] = useState(false);
  const [billingSuccessBanner, setBillingSuccessBanner] = useState(false);
  const announcementsFetchedRef = useRef(false);
  const checkoutReturnKeyRef = useRef<string | null>(null);
  const checkoutSyncedKeyRef = useRef<string | null>(null);
  const [apiAnnouncements, setApiAnnouncements] = useState<
    Array<{
      id: string;
      title: string;
      message: string;
      severity: 'info' | 'warning';
      updatedAt: string;
    }>
  >([]);
  const [dismissedAnnouncementVersions, setDismissedAnnouncementVersions] = useState<
    Record<string, string>
  >(() => {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem('veylo_dismissed_announcements_v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    if (!user) {
      demoSignOutTriggeredRef.current = false;
    }
  }, [user]);

  useEffect(() => {
    if (!demoEntryActive || !authReady) return;
    if ((oauthRedirectCompleted || hasPendingOAuthRedirect()) && user) {
      demoSignOutTriggeredRef.current = false;
      setDemoEntryActive(false);
      setAuthPortalMode(null);
      if (typeof window !== 'undefined') {
        const exitUrl = buildWorkspaceExitAuthUrl(window.location.pathname, window.location.search);
        window.history.replaceState(null, '', exitUrl);
      }
      return;
    }
    setAuthPortalMode(null);
    if (user && !demoSignOutTriggeredRef.current) {
      demoSignOutTriggeredRef.current = true;
      void actions.signOut();
    }
  }, [demoEntryActive, authReady, user, oauthRedirectCompleted, actions]);

  useEffect(() => {
    if (announcementsFetchedRef.current) return;
    announcementsFetchedRef.current = true;
    let active = true;
    fetch('/api/system/announcements')
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            announcements?: Array<{
              id: string;
              title: string;
              message: string;
              severity: 'info' | 'warning';
              updatedAt?: string;
            }>;
          } | null
        ) => {
          if (!active || !data || !Array.isArray(data.announcements)) return;
          setApiAnnouncements(
            data.announcements.map((a) => ({
              id: String(a.id),
              title: String(a.title || ''),
              message: String(a.message || ''),
              severity: a.severity === 'warning' ? 'warning' : 'info',
              updatedAt: String(a.updatedAt || `${a.title}:${a.message}`),
            }))
          );
        }
      )
      .catch(() => {
        // Non-fatal: system announcement banner is optional
      });
    return () => {
      active = false;
    };
  }, []);

  const visibleAnnouncements = useMemo(() => {
    return apiAnnouncements.filter(
      (ann) => dismissedAnnouncementVersions[ann.id] !== ann.updatedAt
    );
  }, [apiAnnouncements, dismissedAnnouncementVersions]);

  const handleDismissAnnouncement = useCallback((id: string, updatedAt: string) => {
    setDismissedAnnouncementVersions((prev) => {
      const next = { ...prev, [id]: updatedAt };
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem('veylo_dismissed_announcements_v1', JSON.stringify(next));
        } catch {
          // Ignore storage quota errors
        }
      }
      return next;
    });
  }, []);

  const openAuthPortal = useCallback((mode: AuthViewMode = 'login') => {
    setDemoEntryActive(false);
    setAuthPortalMode(mode);
    if (typeof window !== 'undefined') {
      const targetUrl = buildAuthUrl(mode, window.location.search);
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      if (currentUrl !== targetUrl) {
        window.history.pushState(null, '', targetUrl);
      }
    }
  }, []);

  const switchAuthPortalMode = useCallback((mode: AuthViewMode) => {
    setAuthPortalMode(mode);
    if (typeof window !== 'undefined') {
      const targetUrl = buildAuthUrl(mode, window.location.search);
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      if (currentUrl !== targetUrl) {
        window.history.pushState(null, '', targetUrl);
      }
    }
  }, []);

  const closeAuthPortal = useCallback(() => {
    setDemoEntryActive(false);
    setAuthPortalMode(null);
    if (typeof window !== 'undefined') {
      const exitUrl = buildWorkspaceExitAuthUrl(window.location.pathname, window.location.search);
      const currentUrl = window.location.pathname + window.location.search + window.location.hash;
      if (currentUrl !== exitUrl) {
        window.history.replaceState(null, '', exitUrl);
      }
    }
  }, []);

  const enterLiveDemo = useCallback(() => {
    setAuthPortalMode(null);
    setDemoEntryActive(true);
    if (typeof window !== 'undefined') {
      const demoUrl = buildLiveDemoUrl();
      if (window.location.pathname + window.location.search !== demoUrl) {
        window.history.pushState(null, '', demoUrl);
      }
    }
  }, []);

  useEffect(() => {
    if (authReady && user && !needsEmailVerification && !demoEntryActive) {
      if (authPortalMode && authPortalMode !== 'reset') {
        setAuthPortalMode(null);
      }
      if (typeof window !== 'undefined') {
        const exitUrl = buildWorkspaceExitAuthUrl(window.location.pathname, window.location.search);
        const currentUrl = window.location.pathname + window.location.search + window.location.hash;
        if (currentUrl !== exitUrl && (authPortalMode || isDirectDemoLocation(window.location.pathname, window.location.search))) {
          window.history.replaceState(null, '', exitUrl);
        }
      }
    }
  }, [authReady, user, needsEmailVerification, demoEntryActive, authPortalMode]);

  useEffect(() => {
    const syncSectionFromLocation = () => {
      if (isLegacyRemovedSectionLocation()) {
        const normalizedPath = window.location.pathname.replace(/\/+$/, '').toLowerCase();
        const basePath =
          normalizedPath === '/automations' || normalizedPath === '/reports'
            ? '/dashboard'
            : window.location.pathname;
        const params = new URLSearchParams(window.location.search);
        const querySection = (params.get('section') || '').toLowerCase();
        if (querySection === 'automations' || querySection === 'reports') {
          params.delete('section');
        }
        const remainingQuery = params.toString();
        const cleanHash = window.location.hash.replace(/^#\/?/, '').toLowerCase();
        const nextHash =
          cleanHash === 'automations' || cleanHash === 'reports' ? '' : window.location.hash;
        const targetUrl = `${basePath}${remainingQuery ? `?${remainingQuery}` : ''}${nextHash}`;
        if (targetUrl !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
          window.history.replaceState(null, '', targetUrl);
        }
        setActiveSection('dashboard');
        return;
      }
      const requested = parseSectionFromLocation();
      if (!requested) return;
      setActiveSection(requested);
    };

    syncSectionFromLocation();

    const handleLocationChange = () => {
      const demo = checkDirectDemoUrl();
      setDemoEntryActive(demo);
      if (demo) {
        setAuthPortalMode(null);
        return;
      }
      setAuthPortalMode(parseCurrentAuthRoute());
      syncSectionFromLocation();
    };
    const handleGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      } else if (e.key === 'Escape') {
        if (commandPaletteOpen) setCommandPaletteOpen(false);
      }
    };
    window.addEventListener('hashchange', handleLocationChange);
    window.addEventListener('popstate', handleLocationChange);
    window.addEventListener('keydown', handleGlobalKey);
    return () => {
      window.removeEventListener('hashchange', handleLocationChange);
      window.removeEventListener('popstate', handleLocationChange);
      window.removeEventListener('keydown', handleGlobalKey);
    };
  }, [commandPaletteOpen]);

  useEffect(() => {
    if (!isPassLocked) return;
    setActiveModal(null);
    setAiCopilotOpen(false);
    setWalkthroughOpen(false);
    setQuoteDealIdToCreate(null);

    if (settingsTab !== 'general' && settingsTab !== 'byos' && settingsTab !== 'security') {
      setSettingsTab('general');
    }
  }, [isPassLocked, settingsTab]);

  const [memberAiAccessEnabled, setMemberAiAccessEnabled] = useState(true);
  const isEffectiveAdminCaller = demoEntryActive || accessContext.isCompanyAdmin;

  useEffect(() => {
    if (
      demoEntryActive ||
      !authReady ||
      !user ||
      needsEmailVerification ||
      !workspace?.id ||
      isEffectiveAdminCaller
    ) {
      setMemberAiAccessEnabled(true);
      return;
    }
    let active = true;
    void fetchAiStatus()
      .then((status) => {
        if (active) setMemberAiAccessEnabled(status.memberAiAccessEnabled !== false);
      })
      .catch(() => {
        // Leave optimistic until server enforces on call
      });
    return () => {
      active = false;
    };
  }, [demoEntryActive, authReady, user, needsEmailVerification, workspace?.id, isEffectiveAdminCaller]);

  const workspaceAiEnabled = demoEntryActive || isEffectiveAdminCaller ? true : memberAiAccessEnabled;
  const effectiveWorkspaceAiLocked = !demoEntryActive && !workspaceAiEnabled;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const paymentIdParam = params.get('payment_id')?.trim();
    const statusParam = params.get('status')?.trim().toLowerCase();
    const billingParam = params.get('billing')?.trim().toLowerCase();
    const hasCheckoutReturn =
      billingParam === 'success' ||
      (Boolean(paymentIdParam) &&
        (!statusParam || statusParam === 'succeeded' || statusParam === 'active'));
    if (!hasCheckoutReturn) return;

    checkoutReturnKeyRef.current = paymentIdParam || billingParam || 'success';
    setBillingSuccessBanner(true);
    setSelectedRecord(null);
    setActiveSection('dashboard');
    window.history.replaceState(null, '', '/');
  }, []);

  useEffect(() => {
    if (!billingSuccessBanner || !authReady || !user || needsEmailVerification) return;
    const key = checkoutReturnKeyRef.current || 'success';
    if (checkoutSyncedKeyRef.current === key) return;
    checkoutSyncedKeyRef.current = key;
    void actions.syncEntitlements();
  }, [billingSuccessBanner, authReady, user, needsEmailVerification, actions]);

  useEffect(() => {
    if (
      authReady &&
      Boolean(user) &&
      !needsEmailVerification &&
      !loadingData &&
      workspace &&
      workspace.onboardingCompleted === false
    ) {
      setWalkthroughOpen(true);
    }
  }, [authReady, user, needsEmailVerification, loadingData, workspace]);

  const handleCloseWalkthrough = useCallback(
    (markCompleted: boolean) => {
      setWalkthroughOpen(false);
      if (markCompleted && workspace && workspace.onboardingCompleted === false) {
        void actions.updateWorkspace({ onboardingCompleted: true });
      }
    },
    [workspace, actions]
  );

  const requestDriveSetupConfirmation = useCallback(() => {
    return new Promise<boolean>((resolve) => {
      driveConfirmResolverRef.current = resolve;
      setDriveConfirmOpen(true);
    });
  }, []);

  const resolveDriveSetupConfirmation = useCallback((confirmed: boolean) => {
    setDriveConfirmOpen(false);
    const resolver = driveConfirmResolverRef.current;
    driveConfirmResolverRef.current = null;
    resolver?.(confirmed);
  }, []);

  const requireAuthForDemo = useCallback((featureName: string) => {
    setDemoLockFeature(featureName);
  }, []);

  const handleConnectStorage = useCallback(
    async (id: StorageProviderId, token?: string) => {
      if (demoEntryActive) {
        setDemoLockFeature('Cloud & Local Storage Sync (BYOS)');
        return;
      }
      await actions.connectStorageProvider(id, {
        accessToken: token,
        confirmDriveSetup: id === 'google-drive' ? requestDriveSetupConfirmation : undefined,
      });
    },
    [actions, demoEntryActive, requestDriveSetupConfirmation]
  );

  const handleReconnectFromTopBar = useCallback(() => {
    if (demoEntryActive) {
      setDemoLockFeature('Cloud & Local Storage Sync (BYOS)');
      return;
    }
    if (!billingSummary.isPlanActive && !canOperateMasterConsole(platformOperatorRole)) {
      setActiveSection('billing');
      return;
    }
    if (byosSyncPaused) {
      void actions.retryByosSync().catch(() => {
        setSettingsTab('byos');
        setActiveSection('settings');
      });
      return;
    }
    if (activeStorageProvider === 'google-drive') {
      void handleConnectStorage(activeStorageProvider).catch(() => {
        setSettingsTab('byos');
        setActiveSection('settings');
      });
    } else {
      setSettingsTab('byos');
      setActiveSection('settings');
    }
  }, [
    actions,
    activeStorageProvider,
    billingSummary.isPlanActive,
    byosSyncPaused,
    demoEntryActive,
    handleConnectStorage,
    platformOperatorRole,
  ]);

  const currency = workspace?.baseCurrency || workspace?.currency || 'USD';
  const interfaceMode: InterfaceMode = workspace?.interfaceMode || 'complete';
  const customStages = workspace?.customStages || DEFAULT_PIPELINE_STAGES;
  const pipelines = workspace?.pipelines || DEFAULT_PIPELINES;
  const customFields = workspace?.customFields || DEFAULT_CUSTOM_FIELDS;
  const userName = user?.displayName || user?.email?.split('@')[0] || 'Workspace Owner';

  const handleSelectSection = useCallback((next: NavSection) => {
    setActiveSection(next);
  }, []);

  const workspaceActions = useMemo<CrmActions>(() => {
    if (!isPassLocked) return actions;
    const promptUpgradeVoid = async () => {
      setUpgradeModalOpen(true);
    };
    const promptUpgradeId = async () => {
      setUpgradeModalOpen(true);
      return '';
    };
    const promptUpgradeNum = async () => {
      setUpgradeModalOpen(true);
      return 0;
    };
    return {
      ...actions,
      updateCustomStages: promptUpgradeVoid,
      updatePipelines: promptUpgradeVoid,
      updateCustomFields: promptUpgradeVoid,
      updateServiceCatalog: promptUpgradeVoid,
      updateSavedViews: promptUpgradeVoid,
      updateFileLinks: promptUpgradeVoid,
      updateDashboardLayout: promptUpgradeVoid,
      applyIndustryBlueprint: promptUpgradeVoid,
      createCompany: promptUpgradeId,
      updateCompany: promptUpgradeVoid,
      deleteCompany: promptUpgradeVoid,
      createContact: promptUpgradeId,
      updateContact: promptUpgradeVoid,
      deleteContact: promptUpgradeVoid,
      mergeDuplicateContacts: promptUpgradeVoid,
      importContactsBulk: promptUpgradeNum,
      importCompaniesBulk: promptUpgradeNum,
      createDeal: promptUpgradeId,
      updateDeal: promptUpgradeVoid,
      moveDealStage: promptUpgradeVoid,
      cloneDeal: promptUpgradeId,
      sendDealToOnboarding: promptUpgradeId,
      deleteDeal: promptUpgradeVoid,
      createActivity: promptUpgradeId,
      completeActivity: promptUpgradeVoid,
      updateActivity: promptUpgradeVoid,
      deleteActivity: promptUpgradeVoid,
      restoreRecord: promptUpgradeVoid,
      permanentlyDeleteRecord: promptUpgradeVoid,
      emptyTrash: promptUpgradeVoid,
      bulkUpdateContacts: promptUpgradeVoid,
      bulkUpdateCompanies: promptUpgradeVoid,
      bulkUpdateDeals: promptUpgradeVoid,
      bulkMoveToTrash: promptUpgradeVoid,
      createCampaign: promptUpgradeId,
      updateCampaign: promptUpgradeVoid,
      deleteCampaign: promptUpgradeVoid,
      sendTemplateToContact: promptUpgradeVoid,
      submitLeadForm: async () => {
        setUpgradeModalOpen(true);
        return { contactId: '', dealId: '' };
      },
      createQuote: promptUpgradeId,
      updateQuote: promptUpgradeVoid,
      updateQuoteStatus: promptUpgradeVoid,
      convertQuoteToInvoice: promptUpgradeVoid,
      deleteQuote: promptUpgradeVoid,
      createBookingLink: promptUpgradeId,
      updateBookingLink: promptUpgradeVoid,
      deleteBookingLink: promptUpgradeVoid,
      bookMeetingSlot: async () => {
        setUpgradeModalOpen(true);
        return { contactId: '', dealId: '' };
      },
      createTeamMember: promptUpgradeId,
      updateTeamMember: promptUpgradeVoid,
      deleteTeamMember: promptUpgradeVoid,
      restoreWorkspaceBackup: async () => {
        setUpgradeModalOpen(true);
        return { companies: 0, contacts: 0, deals: 0, activities: 0, quotes: 0 };
      },
      connectStorageProvider: promptUpgradeVoid,
      disconnectStorageProvider: promptUpgradeVoid,
      retryByosSync: promptUpgradeVoid,
      uploadAttachment: async () => {
        setUpgradeModalOpen(true);
        throw new Error('Activate a workspace pass to upload attachments.');
      },
      relinkAttachment: promptUpgradeVoid,
      deleteAttachment: promptUpgradeVoid,
      retryAttachmentRecovery: async () => {
        setUpgradeModalOpen(true);
        throw new Error('Activate a workspace pass to recover attachments.');
      },
      discardAttachmentRecovery: promptUpgradeVoid,
      reassignRecordForDeparture: async () => {
        setUpgradeModalOpen(true);
        throw new Error('Activate a workspace pass to reassign departure records.');
      },
      persistAndVerifyDepartureSnapshot: async () => {
        setUpgradeModalOpen(true);
        return null;
      },
      verifyDepartureAttachmentBinary: async () => false,
      emergencySuspendMember: actions.emergencySuspendMember,
      authorizeReportExport: async () => {
        setUpgradeModalOpen(true);
        return false;
      },
      completeDepartureHandover: async () => {
        setUpgradeModalOpen(true);
        throw new Error('Activate a workspace pass to finalize departure handover.');
      },
    };
  }, [actions, isPassLocked]);

  const effectiveSection: NavSection =
    interfaceMode === 'simple' && !SIMPLE_ALLOWED_SECTIONS.includes(activeSection)
      ? 'dashboard'
      : activeSection;

  useEffect(() => {
    if (demoEntryActive || !authReady || !user || needsEmailVerification || !workspace?.id) return;
    if (effectiveSection === 'billing') {
      void actions.ensureBillingLoaded().catch(() => undefined);
      return;
    }
    if (effectiveSection === 'settings') {
      void actions.ensureWorkspaceMembersLoaded().catch(() => undefined);
      if (canManageTeam(accessContext)) {
        void actions.ensureInviteCodesLoaded().catch(() => undefined);
      }
      return;
    }
    if (effectiveSection.startsWith('team-')) {
      const scope =
        effectiveSection === 'team-members'
          ? 'members'
          : effectiveSection === 'team-roles'
          ? 'roles'
          : effectiveSection === 'team-collaboration'
          ? 'collaboration'
          : effectiveSection === 'team-performance'
          ? 'performance'
          : 'overview';
      void actions.ensureTeamHubLoaded(scope).catch(() => undefined);
    }
  }, [
    demoEntryActive,
    authReady,
    user,
    needsEmailVerification,
    workspace?.id,
    effectiveSection,
    accessContext,
    actions,
  ]);

  useEffect(() => {
    if (
      demoEntryActive ||
      !authReady ||
      !user ||
      needsEmailVerification ||
      !workspace?.id ||
      !selectedRecord
    ) {
      return;
    }
    void actions.ensureTeamHubLoaded('collaboration').catch(() => undefined);
  }, [demoEntryActive, authReady, user, needsEmailVerification, workspace?.id, selectedRecord, actions]);

  const handleChangeInterfaceMode = async (mode: InterfaceMode) => {
    if (!isPassLocked && mode === 'simple' && !SIMPLE_ALLOWED_SECTIONS.includes(activeSection)) {
      setActiveSection('dashboard');
    }
    await actions.setInterfaceMode(mode);
  };

  const handleExportBackup = () => {
    if (isPassLocked) {
      setActiveSection('billing');
      return;
    }
    const snapshot = actions.exportWorkspaceBackup();
    const filename = downloadWorkspaceBackup(snapshot);
    setBackupToast(
      `Exported ${filename} (${snapshot.deals.length} deals · ${snapshot.contacts.length} contacts · ${snapshot.companies.length} companies · ${snapshot.activities.length} activities).`
    );
    window.setTimeout(() => setBackupToast(null), 5000);
  };

  const handleOpenSettingsTab = useCallback(
    (tab: SettingsTabId) => {
      const allowedLocked = tab === 'general' || tab === 'byos' || tab === 'security';
      setSettingsTab(isPassLocked && !allowedLocked ? 'general' : tab);
      setActiveSection('settings');
    },
    [isPassLocked]
  );

  const handleRequestSignOut = useCallback(async () => {
    if (!demoEntryActive && user && (hasUnsyncedChanges || pendingSyncCount > 0)) {
      setSignOutConfirmOpen(true);
      return;
    }
    await actions.signOut();
  }, [actions, demoEntryActive, hasUnsyncedChanges, pendingSyncCount, user]);

  const handleCompleteOnboardingSetup = useCallback(
    async (result: OnboardingSetupResult) => {
      const cleanName = result.workspaceName.trim();
      await actions.updateWorkspace({
        ...(cleanName ? { name: cleanName } : {}),
        ...(result.storageProvider
          ? { storageProvider: result.storageProvider, storageConnected: false }
          : {}),
        onboardingSetupCompleted: true,
      });
      setActiveSection(result.goToBilling ? 'billing' : 'dashboard');
    },
    [actions]
  );

  const handleSkipOnboardingSetup = useCallback(
    async (partial?: { workspaceName?: string; storageProvider?: StorageProviderId }) => {
      await actions.updateWorkspace({
        ...(partial?.workspaceName ? { name: partial.workspaceName } : {}),
        ...(partial?.storageProvider
          ? { storageProvider: partial.storageProvider, storageConnected: false }
          : {}),
        onboardingSetupCompleted: true,
      });
      setActiveSection('dashboard');
    },
    [actions]
  );

  const isCompanyAdmin = canManageTeam(accessContext);
  // Billing, seats, and subscriptions are strictly Company Admin only and never grantable via custom roles.
  const hasBillingPermission = isCompanyAdmin;
  const effectiveCurrentUid =
    accessContext.uid || user?.uid || (demoEntryActive ? 'local' : workspace?.ownerId || 'local');
  const effectiveIsAdmin = demoEntryActive || isCompanyAdmin;
  const canCreateLeadsPerm = demoEntryActive || canPerformPermission('create_leads');
  const canCreateContactsPerm = demoEntryActive || canPerformPermission('create_contacts');
  const canCreateCompaniesPerm = demoEntryActive || canPerformPermission('create_companies');
  const canManageDealsPerm = demoEntryActive || canPerformPermission('manage_deals');
  const canManageSalesPipelinePerm = demoEntryActive || canPerformPermission('manage_sales_pipeline');
  const canShareRecordsPerm = demoEntryActive || canPerformPermission('share_records');
  const canAcceptAssignmentsPerm = demoEntryActive || canPerformPermission('accept_assignments');
  const canTransferRecordsPerm = demoEntryActive || canPerformPermission('transfer_records');
  const canViewCompanyRevenuePerm = demoEntryActive || canPerformPermission('view_company_revenue');
  const canExportReportsPerm = demoEntryActive || canPerformPermission('export_reports');

  const handleGuardedQuickCreate = useCallback(
    (type: 'contact' | 'company' | 'deal' | 'activity') => {
      if (isPassLocked) {
        setUpgradeModalOpen(true);
        return;
      }
      if (type === 'contact' && !canCreateLeadsPerm && !canCreateContactsPerm) {
        setPermissionDeniedNotice('Your custom role does not allow creating Leads or Contacts.');
        return;
      }
      if (type === 'company' && !canCreateCompaniesPerm) {
        setPermissionDeniedNotice('Your custom role does not allow creating Companies.');
        return;
      }
      if (type === 'deal' && !canManageDealsPerm) {
        setPermissionDeniedNotice('Your custom role does not allow creating or managing Deals.');
        return;
      }
      setPermissionDeniedNotice(null);
      setActiveModal({ kind: type });
    },
    [
      isPassLocked,
      canCreateLeadsPerm,
      canCreateContactsPerm,
      canCreateCompaniesPerm,
      canManageDealsPerm,
    ]
  );
  const visibleFileLinks = useMemo(() => {
    const rawLinks = workspace?.fileLinks || [];
    if (!workspace || demoEntryActive) return rawLinks;
    return filterVisibleFileLinksForCaller(
      {
        schemaVersion: 1,
        exportedAt: '',
        workspace: { ...workspace, fileLinks: rawLinks },
        companies,
        contacts,
        deals,
        activities,
        campaigns,
        quotes,
        automations: [],
        bookingLinks,
        teamMembers: [],
      },
      {
        uid: effectiveCurrentUid,
        role: accessContext.systemRole || 'company_staff',
        isMaster: accessContext.isMasterAdmin,
      }
    );
  }, [
    workspace,
    demoEntryActive,
    companies,
    contacts,
    deals,
    activities,
    campaigns,
    quotes,
    bookingLinks,
    effectiveCurrentUid,
    accessContext.systemRole,
    accessContext.isMasterAdmin,
  ]);

  const isAuthenticatedCloudHydrating = Boolean(
    !demoEntryActive && user && !needsEmailVerification && loadingData
  );
  if ((!authReady && !demoEntryActive) || isAuthenticatedCloudHydrating) {
    return <WorkspaceSkeleton />;
  }

  const requiresAuthPortal =
    !demoEntryActive && (Boolean(authPortalMode) || (authReady && !user));

  if (requiresAuthPortal) {
    return (
      <Suspense fallback={<WorkspaceSkeleton />}>
        <AuthPortal
          initialMode={authPortalMode ?? 'login'}
          needsEmailVerification={needsEmailVerification}
          pendingEmail={
            user?.email ||
            (typeof window !== 'undefined'
              ? new URLSearchParams(window.location.search).get('email') || ''
              : '')
          }
          pendingInviteCode={pendingInviteCode}
          pendingPlatformInviteCode={pendingPlatformInviteCode}
          inviteError={inviteError}
          inviteNotice={inviteNotice}
          onInviteCodeChange={actions.setPendingInviteCode}
          onPlatformInviteCodeChange={actions.setPendingPlatformInviteCode}
          onModeChange={switchAuthPortalMode}
          onTryLiveDemo={enterLiveDemo}
          onClose={closeAuthPortal}
          actions={actions}
        />
      </Suspense>
    );
  }

  if (!demoEntryActive && user && workspace?.suspended === true) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-slate-950 flex items-center justify-center p-4">
        <div
          data-testid="workspace-suspended-screen"
          className="studio-card max-w-md w-full p-6 space-y-4"
        >
          <div className="space-y-1">
            <h1 className="text-lg font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
              Workspace Suspended
            </h1>
            <p className="text-xs text-[#64748B] dark:text-slate-400 leading-relaxed">
              Access to <strong className="text-[#0F172A] dark:text-slate-100">{workspace.name}</strong> has been temporarily suspended by the
              platform administrator. Your BYOS files remain in your own storage; contact platform
              support to restore workspace access.
            </p>
          </div>
          <div className="pt-2 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleRequestSignOut()}
              className="studio-press px-4 py-2 text-xs font-semibold text-white bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 rounded-lg cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const staffKey = user?.uid && workspace?.id ? `${user.uid}:${workspace.id}` : null;
  const shouldShowStaffOnboarding = Boolean(
    !demoEntryActive &&
      user &&
      !needsEmailVerification &&
      workspace &&
      workspace.suspended !== true &&
      accessContext.isCompanyStaff &&
      !isCompanyAdmin &&
      !canOperateMasterConsole(platformOperatorRole) &&
      staffKey &&
      staffOnboardingDoneKey !== staffKey
  );

  const shouldShowOnboardingSetup = Boolean(
    !demoEntryActive &&
      user &&
      !needsEmailVerification &&
      workspace &&
      workspace.suspended !== true &&
      isCompanyAdmin &&
      !canOperateMasterConsole(platformOperatorRole) &&
      !billingSummary.isPlanActive &&
      workspace.onboardingSetupCompleted === false
  );

  if (shouldShowStaffOnboarding && staffKey) {
    const finishStaff = async (partial?: {
      displayName?: string;
    }) => {
      try {
        window.localStorage.setItem('veylo_staff_onboarding_done', staffKey);
        if (partial?.displayName) {
          window.localStorage.setItem(`veylo_staff_display_name_${staffKey}`, partial.displayName);
        }
      } catch {
        // Ignore storage errors
      }
      setStaffOnboardingDoneKey(staffKey);
      // Staff never connect their own Drive or visit BYOS setup — go directly to CRM dashboard.
      setActiveSection('dashboard');
    };
    return (
      <OnboardingSetupModal
        open={true}
        mode="staff"
        initialWorkspaceName={workspace?.name || 'Team Workspace'}
        initialDisplayName={user?.displayName || ''}
        initialEmail={user?.email || ''}
        staffProvisioningStatus="completed"
        staffProvisioningCheckpoint="completed"
        onComplete={finishStaff}
        onSkip={finishStaff}
      />
    );
  }

  if (shouldShowOnboardingSetup) {
    return (
      <OnboardingSetupModal
        open={true}
        mode="admin"
        initialWorkspaceName={workspace?.name || ''}
        onComplete={handleCompleteOnboardingSetup}
        onSkip={handleSkipOnboardingSetup}
      />
    );
  }

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-light-background dark:bg-dark-background text-light-on-surface dark:text-dark-on-surface flex">
      <Sidebar
        activeSection={effectiveSection}
        interfaceMode={interfaceMode}
        onSelectSection={handleSelectSection}
        workspace={workspace}
        counts={{
          openDeals: deals.filter(
            (d) => !d.deletedAt && resolveEffectiveDealStatus(d, customStages) === 'Open'
          ).length,
          contacts: contacts.filter((c) => !c.deletedAt).length,
          companies: companies.filter((c) => !c.deletedAt).length,
          openTasks: activities.filter((a) => !a.deletedAt && a.status === 'Open').length,
          openQuotes: quotes.filter((q) => !q.deletedAt).length,
          filesCount: visibleFileLinks.length,
        }}
        isAuthenticated={Boolean(user)}
        isDemoMode={demoEntryActive}
        isPlanActive={!isPassLocked}
        needsEmailVerification={needsEmailVerification}
        userEmail={user?.email || ''}
        userName={userName}
        onOpenAuth={(mode = 'login') => openAuthPortal(mode)}
        onSignOut={handleRequestSignOut}
        onExportBackup={handleExportBackup}
        onReplayWalkthrough={() => {
          if (!isPassLocked) setWalkthroughOpen(true);
        }}
        onOpenAiCopilot={() => {
          if (isPassLocked) {
            setUpgradeModalOpen(true);
            return;
          }
          setAiCopilotOpen(true);
        }}
        isCompanyAdmin={effectiveIsAdmin}
        isDarkMode={isDarkMode}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        unreadTeamNotifications={teamNotifications.filter((n) => !n.read).length}
        isHydrating={isHydrating}
      />

      <div className="flex-1 min-w-0 w-full flex flex-col overflow-x-clip">
        {demoEntryActive && (
          <div
            data-testid="live-demo-banner"
            className="w-full px-4 lg:px-6 py-2 bg-[#0B1120] text-white text-xs flex flex-wrap items-center justify-between gap-2 border-b border-white/10"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium">
                Interactive Live Demo — Changes reset on refresh.
              </span>
            </div>
            <button
              type="button"
              data-testid="demo-banner-signup-cta"
              onClick={() => openAuthPortal('signup')}
              className="studio-press px-3 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              Sign Up to Save Your Data
            </button>
          </div>
        )}

        {!demoEntryActive &&
          user &&
          accessContext.isCompanyStaff &&
          !workspace?.storageConnected &&
          !staffByosNudgeDismissed && (
            <div
              data-testid="staff-byos-top-nudge"
              className="w-full px-4 lg:px-6 py-2 bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 dark:border-amber-800/70"
            >
              <span className="font-medium">
                Connect your CRM storage to accept transferred Leads and keep records synced.
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  data-testid="staff-byos-nudge-connect"
                  onClick={() => handleOpenSettingsTab('byos')}
                  className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-md cursor-pointer"
                >
                  Connect Storage
                </button>
                <button
                  type="button"
                  data-testid="staff-byos-nudge-dismiss"
                  onClick={() => {
                    setStaffByosNudgeDismissed(true);
                    try {
                      window.localStorage.setItem('veylo_staff_byos_nudge_dismissed', '1');
                    } catch {
                      // Ignore storage errors
                    }
                  }}
                  className="px-2 py-1 text-amber-800 dark:text-amber-300 hover:underline cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

        <TopBar
          activeSection={effectiveSection}
          interfaceMode={interfaceMode}
          onChangeInterfaceMode={handleChangeInterfaceMode}
          workspaceName={workspace?.name || (demoEntryActive || !user ? 'Veylo CRM' : 'Business Workspace')}
          currency={currency}
          contacts={contacts}
          companies={companies}
          deals={deals}
          isAuthenticated={Boolean(user)}
          needsEmailVerification={needsEmailVerification}
          isPlanLocked={isPassLocked}
          onOpenAuth={(mode = 'login') => openAuthPortal(mode)}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onQuickCreate={handleGuardedQuickCreate}
          onOpenAiCopilot={() => {
            if (isPassLocked) {
              setUpgradeModalOpen(true);
              return;
            }
            setAiCopilotOpen(true);
          }}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onJumpToContact={(id) => {
            setActiveSection('contacts');
            setSelectedRecord({ kind: 'contact', id });
          }}
          onJumpToCompany={(id) => {
            setActiveSection('companies');
            setSelectedRecord({ kind: 'company', id });
          }}
          onJumpToDeal={(id) => {
            setActiveSection('pipeline');
            setSelectedRecord({ kind: 'deal', id });
          }}
          syncStatus={syncStatus}
          syncTarget={syncTarget}
          hasUnsyncedChanges={hasUnsyncedChanges}
          storageProvider={workspace?.storageConnected ? activeStorageProvider : 'none'}
          storageConnected={Boolean(workspace?.storageConnected)}
          onReconnectStorage={handleReconnectFromTopBar}
          billingSummary={billingSummary}
          isCompanyAdmin={isCompanyAdmin}
          canManageBilling={hasBillingPermission}
          onNavigateBilling={() => setActiveSection('billing')}
          onOpenUpgradeModal={() => {
            setActiveSection('billing');
          }}
          isDarkMode={isDarkMode}
          onToggleTheme={() => setIsDarkMode((prev) => !prev)}
          syncUiState={syncUiState}
          onRetrySync={actions.refreshSyncState}
          onArchiveNow={actions.triggerArchiveNow}
          onOpenConflicts={() => setConflictDrawerOpen(true)}
        />

        {billingSuccessBanner && (
          <div
            data-testid="billing-success-banner"
            className="mx-4 lg:mx-6 mt-4 p-3 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-3"
          >
            <span>
              {billingSummary.isPlanActive
                ? 'Payment received — your workspace plan & seats have been updated.'
                : 'Payment received — confirming payment and syncing your workspace pass...'}
            </span>
            <button
              type="button"
              onClick={() => setBillingSuccessBanner(false)}
              className="font-semibold underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {!demoEntryActive &&
          Boolean(user) &&
          !needsEmailVerification &&
          isPassLocked &&
          effectiveSection !== 'billing' && (
            <div
              data-testid="readonly-upgrade-banner"
              className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <span className="font-semibold">Read-Only Mode</span>
                <span className="text-amber-900 dark:text-amber-200">
                  {' '}
                  — You can inspect all workspace records. Activate a pass to create, edit, export, or sync BYOS files.
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setUpgradeModalOpen(true)}
                  className="studio-press h-8 px-3 bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-slate-700 text-amber-950 dark:text-amber-200 font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                >
                  Compare Passes
                </button>
                <button
                  type="button"
                  data-testid="readonly-activate-pass-btn"
                  onClick={() => setActiveSection('billing')}
                  className="studio-press h-8 px-3.5 bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 text-white font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                >
                  Activate Pass
                </button>
              </div>
            </div>
          )}

        {needsEmailVerification && (
          <div className="mx-4 lg:mx-6 mt-4 p-3 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
            <span>
              Email verification required for cloud sync. We sent a link to{' '}
              <strong>{user?.email}</strong> — changes currently save locally until verified.
            </span>
            <button
              type="button"
              onClick={() => openAuthPortal('login')}
              className="studio-press px-3 py-1.5 bg-amber-900 hover:bg-amber-950 text-white font-semibold rounded-lg cursor-pointer"
            >
              Verify Email
            </button>
          </div>
        )}

        {authError && (
          <div className="mx-4 lg:mx-6 mt-4 p-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
            {authError}
          </div>
        )}

        {!demoEntryActive &&
          Boolean(user) &&
          !needsEmailVerification &&
          (!syncUiState.postgresAvailable ||
            Boolean(syncUiState.restoreError) ||
            (syncUiState.pendingMemoryDraftsCount ?? 0) > 0) && (
            <div
              role="alert"
              data-testid="postgres-unavailable-banner"
              className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 rounded-xl text-xs text-rose-950 dark:text-rose-100 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                <Database className="w-4 h-4 text-rose-700 dark:text-rose-400 shrink-0 mt-0.5 sm:mt-0" />
                <div className="min-w-0">
                  <p className="font-semibold text-rose-950 dark:text-rose-100">
                    Unable to connect to your CRM database. Changes have not been confirmed as saved.
                  </p>
                  <p className="text-rose-900 dark:text-rose-200 mt-0.5 leading-relaxed">
                    {syncUiState.restoreError ||
                      ((syncUiState.pendingMemoryDraftsCount ?? 0) > 0
                        ? `${syncUiState.pendingMemoryDraftsCount} unsaved draft${syncUiState.pendingMemoryDraftsCount === 1 ? '' : 's'} held temporarily in browser memory. Retry once PostgreSQL is reachable.`
                        : 'Your workspace could not verify connectivity with PostgreSQL.')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                data-testid="retry-postgres-connection-btn"
                onClick={() => void actions.refreshSyncState()}
                className="studio-press h-8 px-3.5 bg-rose-700 hover:bg-rose-800 text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                Retry Connection
              </button>
            </div>
          )}

        {!demoEntryActive && storageQuotaWarning?.exceeded && (
          <div
            role="alert"
            data-testid="local-storage-quota-banner"
            className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-xl text-xs text-red-950 dark:text-red-100 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-red-700 dark:text-red-400 shrink-0 mt-0.5 sm:mt-0" />
              <div className="min-w-0">
                <p className="font-semibold">Browser Storage Running Low</p>
                <p className="text-red-900 dark:text-red-200 mt-0.5 leading-relaxed">
                  {storageQuotaWarning.message ||
                    'Your browser storage is running low. Connect your storage provider and synchronize your data before continuing to create more records.'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleOpenSettingsTab('byos')}
                className="studio-press h-8 px-3 bg-red-700 hover:bg-red-800 text-white font-semibold rounded-lg whitespace-nowrap cursor-pointer"
              >
                Connect Storage
              </button>
              <button
                type="button"
                onClick={handleExportBackup}
                className="studio-press h-8 px-3 bg-white dark:bg-slate-800 border border-red-200 dark:border-red-700 hover:bg-red-100 dark:hover:bg-slate-700 text-red-900 dark:text-red-200 font-semibold rounded-lg whitespace-nowrap cursor-pointer"
              >
                Export Backup
              </button>
              <button
                type="button"
                onClick={() => void actions.dismissStorageQuotaWarning()}
                className="font-semibold underline px-1 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {!demoEntryActive && localCacheError && (
          <div
            role="alert"
            data-testid="local-cache-error-banner"
            className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-xl text-xs text-red-950 dark:text-red-100 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-red-700 dark:text-red-400 shrink-0 mt-0.5 sm:mt-0" />
              <div className="min-w-0">
                <p className="font-semibold">Browser Cache Notice</p>
                <p className="text-red-900 dark:text-red-200 mt-0.5 leading-relaxed">
                  {localCacheError}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleOpenSettingsTab('byos')}
                className="studio-press h-8 px-3 bg-white dark:bg-slate-800 border border-red-200 dark:border-red-700 hover:bg-red-100 dark:hover:bg-slate-700 text-red-900 dark:text-red-200 font-semibold rounded-lg whitespace-nowrap cursor-pointer"
              >
                Storage Settings
              </button>
              <button
                type="button"
                onClick={actions.dismissLocalCacheError}
                className="font-semibold underline px-1 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {!demoEntryActive && migrationState && migrationState.status !== 'completed' && (
          <div
            role="status"
            data-testid="byos-migration-status-banner"
            className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-xl text-xs text-blue-950 dark:text-blue-100 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="min-w-0">
              <p className="font-semibold">
                {migrationState.status === 'uploading' || migrationState.status === 'validating'
                  ? `Synchronizing workspace data (${migrationState.completedRecords} of ${migrationState.totalRecords} records)...`
                  : migrationState.status === 'conflict'
                    ? 'Storage sync found an existing remote copy'
                    : 'Storage verification paused — retry when ready'}
              </p>
              {migrationState.lastError && (
                <p className="text-blue-900 dark:text-blue-200 mt-0.5">{migrationState.lastError}</p>
              )}
            </div>
            {migrationState.status !== 'uploading' && migrationState.status !== 'validating' && (
              <button
                type="button"
                disabled={retryingByosSync}
                onClick={() => void actions.retryByosSync()}
                className="studio-press h-8 px-3.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                {retryingByosSync ? 'Verifying...' : 'Retry Verification'}
              </button>
            )}
          </div>
        )}

        {!demoEntryActive && syncUiState.openConflicts.length > 0 && (
          <div
            role="alert"
            data-testid="sync-conflicts-banner"
            className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 rounded-xl text-xs text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
              <div className="min-w-0">
                <p className="font-semibold text-amber-950 dark:text-amber-100">
                  {syncUiState.openConflicts.length} synchronization conflict
                  {syncUiState.openConflicts.length === 1 ? '' : 's'} need your review
                </p>
                <p className="text-amber-900 dark:text-amber-200 mt-0.5 leading-relaxed">
                  Disjoint field edits were auto-merged cleanly, but overlapping changes require you to pick a winning value.
                </p>
              </div>
            </div>
            <button
              type="button"
              data-testid="open-conflict-drawer-banner-btn"
              onClick={() => setConflictDrawerOpen(true)}
              className="studio-press h-8 px-3.5 bg-amber-900 hover:bg-amber-950 text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              Review conflicts ({syncUiState.openConflicts.length})
            </button>
          </div>
        )}

        {!demoEntryActive &&
          !byosSyncPaused &&
          (syncStatus === 'quota-exceeded' ||
            (Boolean(workspace?.storageConnected) &&
              activeStorageProvider !== 'none' &&
              (syncStatus === 'conflict' || syncStatus === 'read-only'))) && (
            <div
              role="alert"
              data-testid="byos-storage-alert-banner"
              className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 rounded-xl text-xs text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
                <div className="min-w-0">
                  <p className="font-semibold text-amber-950 dark:text-amber-100">
                    {syncStatus === 'conflict'
                      ? 'Storage Sync Conflict Detected'
                      : syncStatus === 'read-only'
                        ? 'Storage Folder Is Read-Only'
                        : 'Browser Storage Running Low'}
                  </p>
                  <p className="text-amber-900 dark:text-amber-200 mt-0.5 leading-relaxed">
                    {syncStatus === 'conflict'
                      ? 'Remote storage changed from another session. Your local edits are safe; review saved copies or retry sync.'
                      : syncStatus === 'read-only'
                        ? 'Grant write permission to your selected folder or reconnect storage to resume automatic saving.'
                        : storageQuotaWarning?.message ||
                          'Your browser storage is running low. Connect your storage provider and synchronize your data before continuing to create more records.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => handleOpenSettingsTab('byos')}
                  className="studio-press h-8 px-3 bg-white dark:bg-slate-800 border border-amber-300 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-slate-700 text-amber-950 dark:text-amber-200 font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                >
                  Open Storage Settings
                </button>
                <button
                  type="button"
                  disabled={retryingByosSync}
                  onClick={() => void actions.retryByosSync()}
                  className="studio-press h-8 px-3.5 bg-amber-900 hover:bg-amber-950 disabled:opacity-60 text-white font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                >
                  {retryingByosSync ? 'Retrying...' : 'Retry Sync'}
                </button>
              </div>
            </div>
          )}

        {!demoEntryActive && byosSyncPaused && (
          <div
            role="status"
            data-testid="byos-sync-paused-banner"
            className="mx-4 lg:mx-6 mt-4 px-4 py-3 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
              <div className="min-w-0">
                <p className="font-semibold text-amber-950 dark:text-amber-100">
                  Cloud sync paused — click Retry Sync to load your existing{' '}
                  <span className="font-mono">{DRIVE_FOLDER_NAME}</span>
                </p>
                {byosSyncPausedReason && (
                  <p className="text-amber-900 dark:text-amber-200 mt-0.5 leading-relaxed">
                    {byosSyncPausedReason} · Local edits remain stored on this device until cloud data is verified.
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={retryingByosSync}
              data-testid="global-retry-byos-sync-btn"
              onClick={() => void actions.retryByosSync()}
              className="studio-press h-8 px-3.5 bg-amber-900 hover:bg-amber-950 disabled:opacity-60 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${retryingByosSync ? 'animate-spin' : ''}`} />
              <span>{retryingByosSync ? 'Retrying Sync...' : 'Retry Sync'}</span>
            </button>
          </div>
        )}

        {inviteError && (
          <div className="mx-4 lg:mx-6 mt-4 p-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
            <span>{inviteError}</span>
            <button
              type="button"
              onClick={actions.clearInviteFeedback}
              className="font-semibold underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {inviteNotice && (
          <div className="mx-4 lg:mx-6 mt-4 p-3 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-2">
            <span>{inviteNotice}</span>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={actions.clearInviteFeedback}
                className="font-semibold underline shrink-0 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {visibleAnnouncements.map((ann) => {
          const isWarning = ann.severity === 'warning';
          return (
            <div
              key={ann.id}
              role="status"
              data-testid={`system-announcement-${ann.id}`}
              className={`mx-4 lg:mx-6 mt-4 px-4 py-3 border rounded-xl text-xs flex items-center justify-between gap-3 ${
                isWarning
                  ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100'
                  : 'bg-[#0B1120] border-white/10 text-white'
              }`}
            >
              <div className="flex items-start sm:items-center gap-3 min-w-0">
                <span
                  className={`w-7 h-7 rounded-lg inline-flex items-center justify-center shrink-0 ${
                    isWarning
                      ? 'bg-amber-100 dark:bg-amber-900/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700'
                      : 'bg-sky-500/20 text-sky-300 border border-sky-400/30'
                  }`}
                >
                  {isWarning ? (
                    <AlertTriangle className="w-3.5 h-3.5" />
                  ) : (
                    <Megaphone className="w-3.5 h-3.5" />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="font-semibold text-xs leading-snug">{ann.title}</p>
                  <p
                    className={`text-xs mt-0.5 leading-relaxed ${
                      isWarning ? 'text-amber-900 dark:text-amber-200' : 'text-slate-300'
                    }`}
                  >
                    {ann.message}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label={`Dismiss announcement ${ann.title}`}
                onClick={() => handleDismissAnnouncement(ann.id, ann.updatedAt)}
                className={`studio-press px-2.5 py-1.5 rounded-lg font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer ${
                  isWarning
                    ? 'bg-amber-100 dark:bg-amber-900/60 hover:bg-amber-200 dark:hover:bg-amber-900 text-amber-950 dark:text-amber-100'
                    : 'bg-white/10 hover:bg-white/15 text-slate-100 border border-white/10'
                }`}
              >
                <X className="w-3.5 h-3.5" />
                <span>Dismiss</span>
              </button>
            </div>
          );
        })}

        {permissionDeniedNotice && (
          <div
            role="alert"
            data-testid="permission-denied-banner"
            className="mx-4 lg:mx-6 mt-4 p-3 bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 rounded-lg text-xs font-medium text-amber-900 dark:text-amber-200 flex items-center justify-between gap-2"
          >
            <span>{permissionDeniedNotice}</span>
            <button
              type="button"
              onClick={() => setPermissionDeniedNotice(null)}
              className="text-amber-800 dark:text-amber-300 hover:text-amber-950 dark:hover:text-amber-100 font-semibold cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {backupToast && (
          <div className="mx-4 lg:mx-6 mt-4 p-3 bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-2">
            <span>{backupToast}</span>
            <button
              type="button"
              onClick={() => setBackupToast(null)}
              className="text-emerald-700 dark:text-emerald-300 hover:text-emerald-950 dark:hover:text-emerald-100 font-semibold cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <main className="flex-1 min-w-0 p-4 sm:p-5 lg:p-6 pb-20 lg:pb-8 max-w-[1600px] w-full mx-auto">
          {loadingData && !workspace ? (
            <ViewSkeleton />
          ) : (
            <Suspense fallback={<ViewSkeleton />}>
              {effectiveSection === 'billing' && (
                <PricingBillingView
                  workspace={workspace}
                  billingSummary={billingSummary}
                  payments={payments}
                  workspaceMembers={workspaceMembers}
                  activeStaffCount={activeStaffCount}
                  pendingInvitesCount={pendingInvitesCount}
                  isAuthenticated={Boolean(user)}
                  isDemoMode={demoEntryActive}
                  isCompanyAdmin={isCompanyAdmin}
                  onOpenAuth={(mode) => openAuthPortal(mode)}
                  onOpenSettingsTab={handleOpenSettingsTab}
                  onOpenTeamHubMembers={() => handleSelectSection('team-members')}
                  onStartCheckout={actions.startDodoCheckout}
                  onOverridePass={actions.overrideScheduledPass}
                  onSyncEntitlements={actions.syncEntitlements}
                  onEnsureBillingLoaded={actions.ensureBillingLoaded}
                  onRefreshBilling={actions.refreshWorkspaceBilling}
                />
              )}

              {effectiveSection === 'feedback' && (
                <FeedbackView
                  user={user}
                  workspace={workspace}
                  displayName={userName}
                  isDemoMode={demoEntryActive}
                  onRequireAuth={() => requireAuthForDemo('submit feedback')}
                  onNavigateBilling={() => setActiveSection('billing')}
                  onRefreshWorkspaceBilling={actions.refreshWorkspaceBilling}
                />
              )}

              {effectiveSection === 'settings' && (
                <SettingsView
                  workspace={workspace}
                  teamMembers={teamMembers}
                  workspaceMembers={workspaceMembers}
                  inviteCodes={inviteCodes}
                  deals={deals}
                  trashedRecords={trashedRecords}
                  auditLogs={auditLogs}
                  actions={actions}
                  accessContext={accessContext}
                  syncStatus={syncStatus}
                  syncUiState={syncUiState}
                  onRetrySync={actions.refreshSyncState}
                  byosSyncPaused={byosSyncPaused}
                  byosSyncPausedReason={byosSyncPausedReason}
                  retryingByosSync={retryingByosSync}
                  pullingFromDrive={pullingFromDrive}
                  onPullFromGoogleDrive={actions.pullFromGoogleDrive}
                  conflictCopies={conflictCopies}
                  pendingSyncCount={pendingSyncCount}
                  hasUnsyncedChanges={hasUnsyncedChanges}
                  storageQuotaWarning={storageQuotaWarning}
                  byosConnectionState={byosConnectionState}
                  migrationState={migrationState}
                  onRetryByosSync={actions.retryByosSync}
                  activeStorageProvider={activeStorageProvider}
                  activeEmailProvider={activeEmailProvider}
                  onChangeStorageProvider={actions.setStorageProvider}
                  onConnectStorage={handleConnectStorage}
                  onDisconnectStorage={actions.disconnectStorageProvider}
                  onChangeEmailProvider={actions.setEmailProvider}
                  emailSenders={emailSenders}
                  onRefreshEmailSenders={refreshEmailSenders}
                  onReplayWalkthrough={() => setWalkthroughOpen(true)}
                  onDeleteWorkspace={actions.deleteWorkspace}
                  billingSummary={billingSummary}
                  activeStaffCount={activeStaffCount}
                  activeTransfersCount={
                    backgroundJobs.jobs.filter(
                      (j) =>
                        j.status === 'queued' ||
                        j.status === 'processing' ||
                        j.status === 'paused'
                    ).length
                  }
                  isPlanActive={!isPassLocked}
                  activeTab={settingsTab}
                  onTabChange={setSettingsTab}
                  onNavigateBilling={() => setActiveSection('billing')}
                  onNavigatePipeline={() => setActiveSection('pipeline')}
                  onOpenUpgradeModal={() => setUpgradeModalOpen(true)}
                  onLoadMoreAuditLogs={() => actions.loadMoreCollection('auditLogs')}
                  isDemoMode={demoEntryActive}
                  onRequireAuth={requireAuthForDemo}
                />
              )}

              {effectiveSection === 'dashboard' &&
                (interfaceMode === 'simple' ? (
                  <SimpleWorkspaceView
                    workspace={workspace}
                    contacts={contacts}
                    deals={deals}
                    activities={activities}
                    quotes={quotes}
                    actions={workspaceActions}
                    onNavigate={handleSelectSection}
                    onSelectRecord={(rec) => setSelectedRecord(rec)}
                    onQuickCreate={handleGuardedQuickCreate}
                    onOpenAiCopilot={() => {
                      if (isPassLocked) {
                        setUpgradeModalOpen(true);
                        return;
                      }
                      setAiCopilotOpen(true);
                    }}
                    aiLocked={effectiveWorkspaceAiLocked}
                    aiEnabled={workspaceAiEnabled}
                    onOpenAiSettings={() => handleOpenSettingsTab('byok')}
                    isDemoMode={demoEntryActive}
                    onRequireAuth={requireAuthForDemo}
                    billingSummary={billingSummary}
                    isCompanyAdmin={effectiveIsAdmin}
                    isAuthenticated={Boolean(user)}
                    onOpenUpgradeModal={() => setUpgradeModalOpen(true)}
                    currentUid={effectiveCurrentUid}
                    teamMembers={teamMembers}
                    teamDirectoryMembers={teamDirectoryMembers}
                    canCreateLeads={canCreateLeadsPerm}
                    canCreateContacts={canCreateContactsPerm}
                    canManageDeals={canManageDealsPerm}
                    canViewCompanyRevenue={canViewCompanyRevenuePerm}
                    isHydrating={isHydrating}
                    hydrationError={hydrationError}
                    onRetryHydration={() => void actions.refreshSyncState()}
                  />
                ) : (
                  <DashboardView
                    workspace={workspace}
                    contacts={contacts}
                    companies={companies}
                    deals={deals}
                    activities={activities}
                    actions={workspaceActions}
                    onNavigate={handleSelectSection}
                    onSelectRecord={(rec) => setSelectedRecord(rec)}
                    onQuickCreate={handleGuardedQuickCreate}
                    billingSummary={billingSummary}
                    isCompanyAdmin={isCompanyAdmin}
                    isDemoMode={demoEntryActive}
                    isAuthenticated={Boolean(user)}
                    onOpenUpgradeModal={() => setUpgradeModalOpen(true)}
                    canCreateLeads={canCreateLeadsPerm}
                    canCreateContacts={canCreateContactsPerm}
                    canCreateCompanies={canCreateCompaniesPerm}
                    canManageDeals={canManageDealsPerm}
                    canViewCompanyRevenue={canViewCompanyRevenuePerm}
                    isHydrating={isHydrating}
                    hydrationError={hydrationError}
                    onRetryHydration={() => void actions.refreshSyncState()}
                    onNotify={showSaveToast}
                  />
                ))}

              {effectiveSection !== 'billing' &&
                effectiveSection !== 'settings' &&
                effectiveSection !== 'feedback' && (
                  <>
                    {effectiveSection === 'pipeline' && (
                      <PipelineView
                        deals={deals}
                        pipelines={pipelines}
                        savedViews={workspace?.savedViews || []}
                        teamMembers={teamMembers}
                        interfaceMode={interfaceMode}
                        currency={currency}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        onNewDeal={(pipelineId) => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          if (!canManageDealsPerm) {
                            setPermissionDeniedNotice('Your custom role does not allow creating Deals.');
                            return;
                          }
                          setActiveModal({ kind: 'deal', defaultPipelineId: pipelineId });
                        }}
                        currentUid={effectiveCurrentUid}
                        isCompanyAdmin={effectiveIsAdmin}
                        canManageDeals={canManageDealsPerm}
                        canManageSalesPipeline={canManageSalesPipelinePerm}
                      />
                    )}

                    {effectiveSection === 'contacts' && (
                      <ContactsView
                        contacts={contacts}
                        companies={companies}
                        customFields={customFields}
                        savedViews={workspace?.savedViews || []}
                        teamMembers={teamMembers}
                        currentUid={effectiveCurrentUid}
                        accessContext={accessContext}
                        staffVisibilityMode={workspace?.staffVisibilityMode}
                        pageLimit={pageLimits.contacts}
                        interfaceMode={interfaceMode}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        onNewContact={() => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          if (!canCreateLeadsPerm && !canCreateContactsPerm) {
                            setPermissionDeniedNotice('Your custom role does not allow creating Leads or Contacts.');
                            return;
                          }
                          setActiveModal({ kind: 'contact' });
                        }}
                        canCreateLeads={canCreateLeadsPerm}
                        canCreateContacts={canCreateContactsPerm}
                        canExportReports={canExportReportsPerm}
                      />
                    )}

                    {effectiveSection === 'companies' && (
                      <CompaniesView
                        companies={companies}
                        contacts={contacts}
                        deals={deals}
                        customFields={customFields}
                        savedViews={workspace?.savedViews || []}
                        teamMembers={teamMembers}
                        pageLimit={pageLimits.companies}
                        currency={currency}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        onNewCompany={() => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          if (!canCreateCompaniesPerm) {
                            setPermissionDeniedNotice('Your custom role does not allow creating Companies.');
                            return;
                          }
                          setActiveModal({ kind: 'company' });
                        }}
                        canCreateCompanies={canCreateCompaniesPerm}
                        canExportReports={canExportReportsPerm}
                      />
                    )}

                    {effectiveSection === 'quotes' && (
                      <QuotesView
                        quotes={quotes}
                        deals={deals}
                        contacts={contacts}
                        companies={companies}
                        serviceCatalog={workspace?.serviceCatalog}
                        currency={currency}
                        workspaceName={workspace?.name || (demoEntryActive || !user ? 'Veylo CRM' : 'Business Workspace')}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        defaultDealIdToCreate={quoteDealIdToCreate}
                        onClearDefaultDeal={() => setQuoteDealIdToCreate(null)}
                        activeEmailProvider={activeEmailProvider}
                        workspaceId={workspace?.id}
                        emailSenders={emailSenders}
                        aiLocked={effectiveWorkspaceAiLocked}
                        aiEnabled={workspaceAiEnabled}
                        onOpenAiSettings={() => handleOpenSettingsTab('byok')}
                        isDemoMode={demoEntryActive}
                        onRequireAuth={requireAuthForDemo}
                        fileLinks={visibleFileLinks}
                        byosConnectionState={byosConnectionState}
                        attachmentOrphans={attachmentOrphans}
                        currentUid={effectiveCurrentUid}
                        isCompanyAdmin={effectiveIsAdmin}
                        onNavigateSettings={() => handleOpenSettingsTab('byos')}
                        canExportReports={canExportReportsPerm}
                      />
                    )}

                    {effectiveSection === 'activities' && (
                      <ActivitiesView
                        activities={activities}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        onNewActivity={() => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          setActiveModal({ kind: 'activity' });
                        }}
                      />
                    )}

                    {effectiveSection === 'outreach' && (
                      <OutreachView
                        contacts={contacts}
                        companies={companies}
                        campaigns={campaigns}
                        customFields={customFields}
                        actions={workspaceActions}
                        workspaceId={workspace?.id || (demoEntryActive ? 'demo-workspace' : undefined)}
                        defaultSenderName={userName}
                        defaultBookingUrl={
                          bookingLinks.find((b) => b.externalUrl)?.externalUrl ||
                          bookingLinks[0]?.externalUrl ||
                          ''
                        }
                        pendingBookingSnippet={pendingBookingSnippet}
                        onConsumeBookingSnippet={() => setPendingBookingSnippet(null)}
                        outreachJobs={backgroundJobs.jobs.filter(
                          (j) => j.type === 'outreach_campaign_batch'
                        )}
                        onEnqueueOutreachBatch={async (payload, label) => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          await backgroundJobs.enqueueOutreachBatchJob(payload, label);
                        }}
                        onJumpToContact={(id) => setSelectedRecord({ kind: 'contact', id })}
                        isDemoMode={demoEntryActive}
                        onRequireAuth={requireAuthForDemo}
                        activeEmailProvider={activeEmailProvider}
                        emailSenders={emailSenders}
                        onOpenEmailSettings={() => handleOpenSettingsTab('byok')}
                      />
                    )}

                    {effectiveSection === 'campaigns' && (
                      <CampaignsView
                        campaigns={campaigns}
                        contacts={contacts}
                        customFields={customFields}
                        actions={workspaceActions}
                        workspaceId={workspace?.id || (demoEntryActive ? 'demo-workspace' : undefined)}
                        onJumpToContact={(id) => setSelectedRecord({ kind: 'contact', id })}
                        onJumpToDeal={(id) => setSelectedRecord({ kind: 'deal', id })}
                        isDemoMode={demoEntryActive}
                        onRequireAuth={requireAuthForDemo}
                        byosConnectionState={byosConnectionState}
                      />
                    )}

                    {effectiveSection === 'scheduler' && (
                      <SchedulerView
                        bookingLinks={bookingLinks}
                        customFields={customFields}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        workspaceName={workspace?.name || (demoEntryActive || !user ? 'Veylo CRM' : 'Business Workspace')}
                        isDemoMode={demoEntryActive}
                        onRequireAuth={() => requireAuthForDemo('Google Calendar & Scheduling')}
                        onInsertIntoOutreach={(bookingUrl) => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          setPendingBookingSnippet(bookingUrl);
                          setActiveSection('outreach');
                        }}
                      />
                    )}

                    {effectiveSection === 'files' && (
                      <FilesView
                        fileLinks={visibleFileLinks}
                        activeStorageProvider={activeStorageProvider}
                        contacts={contacts}
                        companies={companies}
                        deals={deals}
                        quotes={quotes}
                        actions={workspaceActions}
                        onSelectRecord={setSelectedRecord}
                        onNavigateQuotes={() => setActiveSection('quotes')}
                        onNavigateSettings={() => handleOpenSettingsTab('byos')}
                        byosConnectionState={byosConnectionState}
                        attachmentOrphans={attachmentOrphans}
                        currentUid={effectiveCurrentUid}
                        isCompanyAdmin={effectiveIsAdmin}
                        readOnly={isPassLocked}
                        isDemoMode={demoEntryActive}
                        onRequireAuth={requireAuthForDemo}
                      />
                    )}

                    {effectiveSection === 'veylo-ai' && (
                      <VeyloAiWorkspaceView
                        workspaceId={workspace?.id || 'local'}
                        defaultCurrency={currency}
                        deals={deals}
                        contacts={contacts}
                        companies={companies}
                        activities={activities}
                        quotes={quotes}
                        pipelines={pipelines}
                        crmContextSummary={`Workspace: ${workspace?.name || (demoEntryActive || !user ? 'Veylo CRM' : 'Business Workspace')} (${currency}). Contacts: ${contacts.filter((c) => !c.deletedAt).length}, Companies: ${companies.filter((c) => !c.deletedAt).length}, Open Deals: ${deals.filter((d) => !d.deletedAt && resolveEffectiveDealStatus(d, customStages) === 'Open').length} totaling ${roundCurrencyAmount(deals.filter((d) => !d.deletedAt && resolveEffectiveDealStatus(d, customStages) === 'Open').reduce((sum, d) => sum + convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount, 0), currency)} ${currency}, Open Tasks: ${activities.filter((a) => !a.deletedAt && a.status === 'Open').length}.`}
                        accessContext={accessContext}
                        staffVisibilityMode={workspace?.staffVisibilityMode}
                        aiEnabled={workspaceAiEnabled}
                        isDemoMode={demoEntryActive}
                        isAdmin={effectiveIsAdmin}
                        currentUid={effectiveCurrentUid}
                        workspaceMembers={workspaceMembers}
                        actions={workspaceActions}
                        onSelectRecord={(kind, id) => setSelectedRecord({ kind, id })}
                        onOpenCaptureModal={() => {
                          if (isPassLocked) {
                            setUpgradeModalOpen(true);
                            return;
                          }
                          setAiCopilotOpen(true);
                        }}
                        onOpenAiSettings={() => handleOpenSettingsTab('byok')}
                        onRequireAuth={requireAuthForDemo}
                      />
                    )}

                    {effectiveSection === 'history' && (
                      <HistoryView
                        workspaceId={workspace?.id || 'local'}
                        currentUid={effectiveCurrentUid}
                        contacts={contacts}
                        companies={companies}
                        deals={deals}
                        activities={activities}
                        quotes={quotes}
                        persistedHistoryEvents={crmHistoryEvents}
                        useLegacyIndexedDbHistory={
                          !demoEntryActive && activeStorageProvider === 'local-folder'
                        }
                        staffVisibilityMode={workspace?.staffVisibilityMode}
                        isCompanyStaff={Boolean(accessContext.isCompanyStaff)}
                        onSelectRecord={(kind, id) => setSelectedRecord({ kind, id })}
                      />
                    )}

                    {effectiveSection.startsWith('team-') && (
                      <TeamHubView
                        activeSection={
                          (effectiveSection === 'team-overview' ||
                          effectiveSection === 'team-members' ||
                          effectiveSection === 'team-roles' ||
                          effectiveSection === 'team-collaboration' ||
                          effectiveSection === 'team-performance'
                            ? effectiveSection
                            : 'team-overview') as
                            | 'team-overview'
                            | 'team-members'
                            | 'team-roles'
                            | 'team-collaboration'
                            | 'team-performance'
                        }
                        interfaceMode={interfaceMode}
                        onSelectSection={handleSelectSection}
                        workspace={workspace}
                        accessContext={accessContext}
                        effectivePermissions={demoEntryActive ? undefined : effectivePermissions}
                        billingSummary={billingSummary}
                        workspaceMembers={workspaceMembers}
                        inviteCodes={inviteCodes}
                        teamMembers={teamMembers}
                        teamDirectoryMembers={teamDirectoryMembers}
                        teamCustomRoles={teamCustomRoles}
                        teamShares={teamShares}
                        leadAssignments={leadAssignments}
                        ownershipTransfers={ownershipTransfers}
                        teamSettings={teamSettings}
                        teamNotifications={teamNotifications}
                        teamActivity={teamActivity}
                        teamSeats={teamSeats}
                        teamPerformanceAttestations={teamPerformanceAttestations}
                        contacts={contacts}
                        deals={deals}
                        companies={companies}
                        activities={activities}
                        quotes={quotes}
                        fileLinks={visibleFileLinks}
                        byosConnected={Boolean(workspace?.storageConnected)}
                        actions={workspaceActions}
                        currency={currency}
                        isDemoMode={demoEntryActive}
                        isAuthenticated={Boolean(user)}
                        isPlanLocked={isPassLocked}
                        emailSenders={emailSenders}
                        onNavigateBilling={() => setActiveSection('billing')}
                        onNavigateEmailIntegrations={() => handleOpenSettingsTab('byok')}
                        onNavigateStorage={() => handleOpenSettingsTab('byos')}
                        onOpenUpgradeModal={() => setUpgradeModalOpen(true)}
                        onSelectRecord={(rec) => setSelectedRecord(rec)}
                      />
                    )}
                  </>
                )}
            </Suspense>
          )}
        </main>
      </div>

      {/* Non-Blocking Background Task Queue Tray */}
      <BackgroundJobsTray
        jobs={backgroundJobs.jobs}
        onCancelJob={backgroundJobs.cancelJob}
        onPauseJob={backgroundJobs.pauseJob}
        onResumeJob={backgroundJobs.resumeJob}
        onDismissJob={backgroundJobs.dismissJob}
        onClearFinished={backgroundJobs.clearFinishedJobs}
      />

      {/* Lazy Overlays */}
      <Suspense fallback={null}>
        {selectedRecord && (
          <RecordDetailDrawer
            selected={selectedRecord}
            onSelectRecord={setSelectedRecord}
            onClose={() => setSelectedRecord(null)}
            currency={currency}
            pipelines={pipelines}
            customFields={customFields}
            contacts={contacts}
            companies={companies}
            deals={deals}
            activities={activities}
            quotes={quotes}
            actions={workspaceActions}
            readOnly={isPassLocked}
            onOpenUpgrade={() => setUpgradeModalOpen(true)}
            onEditContact={(contact) => {
              if (isPassLocked) {
                setUpgradeModalOpen(true);
                return;
              }
              setActiveModal({
                kind: 'contact',
                editing: contact,
                baseRevision: actions.getRecordRevision?.('contacts', contact.id),
              });
            }}
            onEditCompany={(company) => {
              if (isPassLocked) {
                setUpgradeModalOpen(true);
                return;
              }
              setActiveModal({
                kind: 'company',
                editing: company,
                baseRevision: actions.getRecordRevision?.('companies', company.id),
              });
            }}
            onEditDeal={(deal) => {
              if (isPassLocked) {
                setUpgradeModalOpen(true);
                return;
              }
              if (!canManageDealsPerm) {
                setPermissionDeniedNotice('Your custom role does not allow editing Deals.');
                return;
              }
              setActiveModal({
                kind: 'deal',
                editing: deal,
                baseRevision: actions.getRecordRevision?.('deals', deal.id),
              });
            }}
            onNewDealForContext={(ctx) => {
              if (isPassLocked) {
                setUpgradeModalOpen(true);
                return;
              }
              if (!canManageDealsPerm) {
                setPermissionDeniedNotice('Your custom role does not allow creating Deals.');
                return;
              }
              setActiveModal({
                kind: 'deal',
                defaultContactId: ctx.contactId,
                defaultCompanyId: ctx.companyId,
              });
            }}
            onCreateQuoteForDeal={(dealId) => {
              if (isPassLocked) {
                setUpgradeModalOpen(true);
                return;
              }
              setQuoteDealIdToCreate(dealId);
              setActiveSection('quotes');
            }}
            activeEmailProvider={activeEmailProvider}
            workspaceId={workspace?.id}
            emailSenders={emailSenders}
            activeStorageProvider={activeStorageProvider}
            fileLinks={visibleFileLinks}
            aiLocked={effectiveWorkspaceAiLocked}
            aiEnabled={workspaceAiEnabled}
            onOpenAiSettings={() => handleOpenSettingsTab('byok')}
            isDemoMode={demoEntryActive}
            onRequireAuth={requireAuthForDemo}
            teamDirectoryMembers={teamDirectoryMembers}
            teamShares={teamShares}
            ownershipTransfers={ownershipTransfers}
            currentUid={effectiveCurrentUid}
            isCompanyAdmin={effectiveIsAdmin}
            accessContext={accessContext}
            staffVisibilityMode={workspace?.staffVisibilityMode}
            onOpenVeyloAi={() => {
              setSelectedRecord(null);
              handleSelectSection('veylo-ai');
            }}
            byosConnectionState={byosConnectionState}
            attachmentOrphans={attachmentOrphans}
            onNavigateSettings={() => handleOpenSettingsTab('byos')}
            canShareRecords={canShareRecordsPerm}
            canTransferRecords={canTransferRecordsPerm}
            canAcceptAssignments={canAcceptAssignmentsPerm}
            canManageDeals={canManageDealsPerm}
          />
        )}

        {!isPassLocked && aiCopilotOpen && (
          <AiCopilotModal
            pipelines={pipelines}
            companies={companies}
            actions={actions}
            crmContextSummary={`Workspace: ${workspace?.name || (demoEntryActive || !user ? 'Veylo CRM' : 'Business Workspace')} (${currency}). Contacts: ${contacts.length}, Companies: ${companies.length}, Open Deals: ${deals.filter((d) => d.status === 'Open').length} totaling ${roundCurrencyAmount(deals.filter((d) => d.status === 'Open').reduce((sum, d) => sum + convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount, 0), currency)} ${currency}, Open Tasks: ${activities.filter((a) => a.status === 'Open').length}.`}
            aiLocked={effectiveWorkspaceAiLocked}
            aiEnabled={workspaceAiEnabled}
            isAdmin={effectiveIsAdmin}
            workspaceId={workspace?.id || ''}
            currentUid={effectiveCurrentUid}
            workspaceMembers={workspaceMembers}
            onOpenAiSettings={() => handleOpenSettingsTab('byok')}
            isDemoMode={demoEntryActive}
            onRequireAuth={requireAuthForDemo}
            onClose={() => setAiCopilotOpen(false)}
            onCreated={(rec) => {
              if (rec) setSelectedRecord(rec);
            }}
          />
        )}

        {commandPaletteOpen && (
          <CommandPaletteModal
            open={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            interfaceMode={interfaceMode}
            currency={currency}
            contacts={contacts}
            companies={companies}
            deals={deals}
            quotes={quotes}
            onNavigate={handleSelectSection}
            onChangeInterfaceMode={handleChangeInterfaceMode}
            onSelectRecord={setSelectedRecord}
            onQuickCreate={handleGuardedQuickCreate}
            onOpenAiCopilot={() => {
              if (isPassLocked) {
                setUpgradeModalOpen(true);
                return;
              }
              setAiCopilotOpen(true);
            }}
            onExportBackup={handleExportBackup}
            onOpenAuth={(mode) => openAuthPortal(mode)}
          />
        )}

        {upgradeModalOpen && (
          <UpgradeModal
            open={upgradeModalOpen}
            onClose={() => setUpgradeModalOpen(false)}
            billingSummary={billingSummary}
            workspaceName={workspace?.name || (demoEntryActive || !user ? 'Veylo CRM' : 'Business Workspace')}
            isAuthenticated={Boolean(user)}
            isDemoMode={demoEntryActive}
            isCompanyAdmin={isCompanyAdmin}
            activeStaffCount={activeStaffCount}
            pendingInvitesCount={pendingInvitesCount}
            onOpenTeamHubMembers={() => handleSelectSection('team-members')}
            onOpenAuth={(mode) => openAuthPortal(mode)}
            onStartCheckout={actions.startDodoCheckout}
          />
        )}
      </Suspense>

      {/* Create / Edit Modals */}
      {!isPassLocked && activeModal?.kind === 'contact' && (
        <ContactModal
          initial={activeModal.editing}
          companies={companies}
          customFields={customFields}
          canCreateLeads={canCreateLeadsPerm}
          canCreateContacts={canCreateContactsPerm}
          onClose={() => setActiveModal(null)}
          onSave={async (payload) => {
            if (activeModal.editing) {
              await actions.updateContact(activeModal.editing.id, payload, {
                baseRevision: activeModal.baseRevision,
                baseSnapshot: activeModal.editing as unknown as Record<string, unknown>,
              });
              showSaveToast('Contact updated.');
            } else {
              const id = await actions.createContact(payload);
              setSelectedRecord({ kind: 'contact', id });
              showSaveToast('Contact created.');
            }
          }}
        />
      )}

      {!isPassLocked && activeModal?.kind === 'company' && (
        <CompanyModal
          initial={activeModal.editing}
          currency={currency}
          customFields={customFields}
          onClose={() => setActiveModal(null)}
          onSave={async (payload) => {
            if (activeModal.editing) {
              await actions.updateCompany(activeModal.editing.id, payload, {
                baseRevision: activeModal.baseRevision,
                baseSnapshot: activeModal.editing as unknown as Record<string, unknown>,
              });
              showSaveToast('Company updated.');
            } else {
              const id = await actions.createCompany(payload);
              setSelectedRecord({ kind: 'company', id });
              showSaveToast('Company created.');
            }
          }}
        />
      )}

      {!isPassLocked && activeModal?.kind === 'deal' && (
        <DealModal
          initial={activeModal.editing}
          currency={currency}
          defaultContactId={activeModal.defaultContactId}
          defaultCompanyId={activeModal.defaultCompanyId}
          defaultPipelineId={activeModal.defaultPipelineId}
          companies={companies}
          contacts={contacts}
          pipelines={pipelines}
          customFields={customFields}
          existingDeals={deals}
          accessContext={accessContext}
          staffVisibilityMode={workspace?.staffVisibilityMode}
          onClose={() => setActiveModal(null)}
          onSave={async (payload) => {
            if (activeModal.editing) {
              await actions.updateDeal(activeModal.editing.id, payload, {
                baseRevision: activeModal.baseRevision,
                baseSnapshot: activeModal.editing as unknown as Record<string, unknown>,
              });
              showSaveToast('Deal updated.');
            } else {
              const id = await actions.createDeal(payload);
              setSelectedRecord({ kind: 'deal', id });
              showSaveToast('Deal created.');
            }
          }}
        />
      )}

      {!isPassLocked && activeModal?.kind === 'activity' && (
        <ActivityModal
          defaultContactId={activeModal.defaultContactId}
          defaultCompanyId={activeModal.defaultCompanyId}
          defaultDealId={activeModal.defaultDealId}
          contacts={contacts}
          companies={companies}
          deals={deals}
          onClose={() => setActiveModal(null)}
          onSave={async (payload) => {
            await actions.createActivity(payload);
            showSaveToast('Activity saved.');
          }}
        />
      )}

      {!isPassLocked && (
        <OnboardingWalkthroughModal
          open={walkthroughOpen}
          onClose={handleCloseWalkthrough}
          onJumpToSection={(section) => handleSelectSection(section)}
          onOpenAiCopilot={() => setAiCopilotOpen(true)}
        />
      )}

      {driveConfirmOpen && (
        <AccessibleDialog
          onClose={() => resolveDriveSetupConfirmation(false)}
          ariaLabel="Confirm Google Drive Workspace Setup"
          backdropClassName="bg-black/65"
          panelClassName="studio-modal studio-animate-in relative z-10 w-full max-w-md mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display tracking-[-0.02em]">
                Create Dedicated Google Drive Folder?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 bg-white dark:bg-slate-900">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                This workspace requests strictly the <span className="font-mono">drive.file</span> scope
                and will create folder <strong className="text-slate-900 dark:text-white">{DRIVE_FOLDER_NAME}</strong>{' '}
                containing <strong className="text-slate-900 dark:text-white">{DRIVE_WORKSPACE_FILE_NAME}</strong> in
                your Google Drive, then auto-sync edits every 5 seconds.
              </p>
            </div>
            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => resolveDriveSetupConfirmation(false)}
                className="studio-press h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => resolveDriveSetupConfirmation(true)}
                className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
              >
                Confirm &amp; Connect Google Drive
              </button>
            </div>
        </AccessibleDialog>
      )}
      {demoLockFeature && (
        <AccessibleDialog
          onClose={() => setDemoLockFeature(null)}
          ariaLabel="Sign up to unlock"
          testId="demo-lock-modal"
          backdropClassName="bg-black/65"
          panelClassName="studio-modal studio-animate-in relative z-10 w-full max-w-md mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 flex items-center justify-center shrink-0">
                <Lock className="w-4 h-4 text-[#2563EB] dark:text-blue-400" />
              </span>
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display tracking-[-0.02em]">
                  Sign up to unlock
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{demoLockFeature}</p>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-2.5 bg-white dark:bg-slate-900">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                <strong className="text-slate-900 dark:text-white">{demoLockFeature}</strong> is disabled inside the ephemeral Interactive Live Demo. Create a free cloud account to connect your own OAuth storage, SMTP/email providers, Veylo AI credits, billing, and team invites.
              </p>
            </div>
            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDemoLockFeature(null)}
                className="studio-press h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Keep Exploring Demo
              </button>
              <button
                type="button"
                onClick={() => {
                  setDemoLockFeature(null);
                  openAuthPortal('login');
                }}
                className="studio-press h-9 px-3 text-xs font-medium text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Sign In
              </button>
              <button
                type="button"
                data-testid="demo-lock-signup-btn"
                onClick={() => {
                  setDemoLockFeature(null);
                  openAuthPortal('signup');
                }}
                className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
              >
                Create Free Account
              </button>
            </div>
        </AccessibleDialog>
      )}
      {pendingLegacyMigration &&
        (pendingLegacyMigration.status === 'prompt' ||
          pendingLegacyMigration.status === 'migrating') && (
          <AccessibleDialog
            onClose={() => actions.dismissLegacyMigration()}
            closeOnEscape={pendingLegacyMigration.status !== 'migrating'}
            ariaLabel="Migrate Legacy BYOS File"
            testId="legacy-migration-modal"
            backdropClassName="bg-black/65"
            panelClassName="studio-modal studio-animate-in relative z-10 w-full max-w-lg mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
          >
              <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-2">
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display tracking-[-0.02em]">
                  Legacy <span className="font-mono">{pendingLegacyMigration.legacyFileName}</span> Detected
                </h3>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-3 text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900">
                <p className="leading-relaxed">
                  We found an existing monolithic backup at{' '}
                  <code className="font-mono text-slate-900 dark:text-white">{pendingLegacyMigration.sourcePath}</code>.
                  Migrate non-destructively to the partitioned JSON layout (500 records / 512 KB per partition, rebuildable indexes, and journaled recovery). Your legacy file will remain untouched for safety.
                </p>
                {!pendingLegacyMigration.workspaceIdMatch && (
                  <div className="p-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg text-amber-900 dark:text-amber-200">
                    Note: The legacy file&apos;s workspace ID differs from your active workspace. Review counts before migrating.
                  </div>
                )}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 p-3 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg font-mono text-[11px] text-slate-900 dark:text-slate-100">
                  <span>Contacts: {pendingLegacyMigration.recordCounts.contacts}</span>
                  <span>Companies: {pendingLegacyMigration.recordCounts.companies}</span>
                  <span>Deals: {pendingLegacyMigration.recordCounts.deals}</span>
                  <span>Tasks: {pendingLegacyMigration.recordCounts.activities}</span>
                  <span>Quotes: {pendingLegacyMigration.recordCounts.quotes}</span>
                  <span>Campaigns: {pendingLegacyMigration.recordCounts.campaigns}</span>
                </div>
                {pendingLegacyMigration.error && (
                  <p role="alert" className="text-red-600 dark:text-red-400 font-medium">{pendingLegacyMigration.error}</p>
                )}
              </div>
              <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex justify-end gap-2.5">
                <button
                  type="button"
                  disabled={pendingLegacyMigration.status === 'migrating'}
                  onClick={() => actions.dismissLegacyMigration()}
                  className="studio-press h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer disabled:opacity-50"
                >
                  Remind Me Later
                </button>
                <button
                  type="button"
                  disabled={pendingLegacyMigration.status === 'migrating'}
                  data-testid="legacy-migration-confirm-btn"
                  onClick={() => void actions.runLegacyMigration()}
                  className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer disabled:opacity-50"
                >
                  {pendingLegacyMigration.status === 'migrating'
                    ? 'Migrating Partitions...'
                    : 'Migrate to Partitioned JSON'}
                </button>
              </div>
          </AccessibleDialog>
        )}

      {signOutConfirmOpen && (
        <AccessibleDialog
          onClose={() => setSignOutConfirmOpen(false)}
          closeOnEscape={!signingOutDiscard}
          ariaLabel="Unsynchronized local changes"
          testId="signout-unsynced-modal"
          backdropClassName="bg-black/65"
          panelClassName="studio-modal studio-animate-in relative z-10 w-full max-w-md mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display tracking-[-0.02em]">
                Save Your Changes Before Signing Out?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-2.5 bg-white dark:bg-slate-900">
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                You have CRM changes stored only on this device that have not been saved to your personal storage provider yet.
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Connect Google Drive or a Local Folder and finish synchronizing before leaving so you do not lose recent work.
              </p>
            </div>
            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={signingOutDiscard}
                onClick={() => setSignOutConfirmOpen(false)}
                className="studio-press h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="signout-discard-btn"
                disabled={signingOutDiscard}
                onClick={async () => {
                  setSigningOutDiscard(true);
                  try {
                    await actions.signOut({ forceDiscardLocal: true });
                    setSignOutConfirmOpen(false);
                  } finally {
                    setSigningOutDiscard(false);
                  }
                }}
                className="studio-press h-9 px-3 text-xs font-medium text-red-700 dark:text-red-300 bg-white dark:bg-slate-900 border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg cursor-pointer disabled:opacity-50"
              >
                {signingOutDiscard ? 'Signing Out...' : 'Discard & Sign Out'}
              </button>
              <button
                type="button"
                data-testid="signout-connect-sync-btn"
                disabled={signingOutDiscard}
                onClick={() => {
                  setSignOutConfirmOpen(false);
                  if (workspace?.storageConnected && activeStorageProvider !== 'none') {
                    void actions.retryByosSync().catch(() => {
                      handleOpenSettingsTab('byos');
                    });
                  } else {
                    handleOpenSettingsTab('byos');
                  }
                }}
                className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
              >
                Connect &amp; Sync Now
              </button>
            </div>
        </AccessibleDialog>
      )}

      {!demoEntryActive && Boolean(user) && !needsEmailVerification && (
        <SupportTallyWidget
          userId={user?.uid || null}
          customerName={user?.displayName || user?.email?.split('@')[0] || null}
          customerEmail={user?.email || null}
          getAuthToken={user ? (forceRefresh) => user.getIdToken(forceRefresh) : undefined}
          onOpenFeedback={() => handleSelectSection('feedback')}
        />
      )}

      {!demoEntryActive && (
        <ConflictResolutionDrawer
          open={conflictDrawerOpen}
          conflicts={syncUiState.openConflicts}
          onClose={() => setConflictDrawerOpen(false)}
          onResolveConflict={actions.resolveSyncConflict}
        />
      )}

      {/* Compact Mobile Bottom Navigation */}
      <nav
        aria-label="Mobile quick navigation"
        data-testid="mobile-bottom-nav"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 h-14 bg-white dark:bg-[#0F1623] border-t border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] grid grid-cols-5 items-center px-1"
      >
        <button
          type="button"
          onClick={() => handleSelectSection('dashboard')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            effectiveSection === 'dashboard'
              ? 'text-light-primary dark:text-dark-primary font-semibold'
              : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
          }`}
        >
          <LayoutDashboard className="w-4 h-4" />
          <span>{interfaceMode === 'simple' ? 'Today' : 'Home'}</span>
        </button>
        <button
          type="button"
          onClick={() => handleSelectSection('pipeline')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            effectiveSection === 'pipeline'
              ? 'text-light-primary dark:text-dark-primary font-semibold'
              : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
          }`}
        >
          <Kanban className="w-4 h-4" />
          <span>{interfaceMode === 'simple' ? 'Deals' : 'Pipeline'}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            if (isPassLocked) {
              setUpgradeModalOpen(true);
              return;
            }
            setAiCopilotOpen(true);
          }}
          className="flex flex-col items-center justify-center gap-0.5 text-[10px] font-semibold text-light-primary dark:text-dark-primary cursor-pointer"
        >
          <Sparkles className="w-4 h-4" />
          <span>Veylo AI</span>
        </button>
        <button
          type="button"
          onClick={() => handleSelectSection('contacts')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            effectiveSection === 'contacts'
              ? 'text-light-primary dark:text-dark-primary font-semibold'
              : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Contacts</span>
        </button>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(true)}
          className="flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant cursor-pointer"
        >
          <Menu className="w-4 h-4" />
          <span>Menu</span>
        </button>
      </nav>

      {saveToast && (
        <div
          role={saveToast.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          data-testid="crm-save-toast"
          className={`fixed bottom-20 lg:bottom-5 right-4 z-50 px-4 py-2.5 rounded-xl border shadow-lg text-xs font-medium flex items-center gap-2 ${
            saveToast.tone === 'error'
              ? 'bg-rose-50 dark:bg-rose-950 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              : 'bg-emerald-50 dark:bg-emerald-950 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <span>{saveToast.message}</span>
        </div>
      )}
    </div>
  );
}
