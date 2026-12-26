import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  User,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
} from 'firebase/auth';
import {
  Timestamp,
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  Activity as ActivityIcon,
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Cloud,
  CloudOff,
  Copy,
  Gift,
  HardDrive,
  History,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  Lock,
  LogOut,
  Megaphone,
  Menu,
  MessageSquare,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  canInviteOrDeletePlatformAdmins,
  canOperateMasterConsole,
  isMasterAdminContext,
  isMasterAdminSession,
} from '../lib/adminConfig';
import {
  MasterDirectorySummary,
  MasterPlanActionPayload,
  MasterPlanActionResult,
  MasterPlanActionType,
  MasterUserDirectoryRow,
} from '../lib/masterAdminUsers';
import type { MasterRevenueAnalytics } from '../lib/masterRevenue';
import {
  PurgeSeededSummary,
  createEmptyPurgeSummary,
  isDemoVaultFileLink,
} from '../lib/seededCleanup';
import {
  ChunkSample,
  MemorySample,
  PerformanceMetricEntry,
  clearPerformanceSnapshots,
  getPerformanceSnapshots,
  sampleLoadedChunks,
  sampleMemoryUsage,
  subscribePerformanceSnapshots,
  usePerformanceMonitor,
} from '../hooks/usePerformanceMonitor';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import {
  OperationType,
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  isFirebaseConfigured,
} from '../lib/firebase';
import {
  AuditLogEntry,
  CompanyLicense,
  CurrencyCode,
  PlatformAdminInvite,
  PlatformAdminMember,
  PlatformOperatorRole,
  StorageProviderId,
  SystemAnnouncement,
  Workspace,
} from '../types/crm';
import { formatCurrency, formatShortDate } from '../utils/formatters';
import { BrandLogo } from './BrandLogo';
import type { ClientFeedbackReport } from './FeedbackView';
import { MasterAiOperationsTab } from './MasterAiOperationsTab';
import { MasterFeedbackTab } from './MasterFeedbackTab';
import { MasterRevenueSection } from './MasterRevenueSection';
import { MasterTallyConfigTab } from './MasterTallyConfigTab';
import { VirtualizedTable } from './VirtualizedTable';

type AdminTab =
  | 'overview'
  | 'accounts'
  | 'users'
  | 'ai'
  | 'feedback'
  | 'announcements'
  | 'activity'
  | 'licenses'
  | 'team'
  | 'integrations'
  | 'performance';
type ActivityCategory = 'all' | 'auth' | 'exports' | 'imports' | 'deletions';
type UserStatusFilter =
  | 'all'
  | 'active'
  | 'expiring_7d'
  | 'expiring_30d'
  | 'expired'
  | 'suspended'
  | 'refunded'
  | 'auth_disabled';
type WorkspaceCategoryFilter =
  | 'all'
  | 'monthly'
  | 'multi_year'
  | 'extra_seats'
  | 'free_giveaways';

interface WorkspaceInspectorStats {
  companies: number;
  contacts: number;
  deals: number;
  quotes: number;
  activities: number;
}

interface TwoFactorSetupInfo {
  configured: boolean;
  fallbackAllowed: boolean;
  hasSessionSecret?: boolean;
  suggestedSecret?: string;
  otpauthUri?: string;
  qrDataUrl?: string;
}

interface PendingPlanModalState {
  user: MasterUserDirectoryRow;
  targetWorkspaceId: string;
  action: MasterPlanActionType | 'cancel_entitlement';
  label: string;
  cancelEntitlementId?: string;
  payload: MasterPlanActionPayload | { reason?: string };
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

function formatExactTimestamp(isoOrDate: string | Date): string {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '—';
  const day = String(d.getDate()).padStart(2, '0');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = months[d.getMonth()];
  const year = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${day} ${mon} ${year}, ${hh}:${mm}:${ss}`;
}

function getActionDisplay(action: string): {
  label: string;
  category: Exclude<ActivityCategory, 'all'>;
  toneClass: string;
} {
  switch (action) {
    case 'USER_SIGNED_UP':
      return { label: 'Account Signup', category: 'auth', toneClass: 'text-emerald-700 font-medium' };
    case 'WORKSPACE_CREATED':
      return { label: 'Workspace Created', category: 'auth', toneClass: 'text-blue-700 font-medium' };
    case 'USER_LOGGED_IN':
      return { label: 'User Login', category: 'auth', toneClass: 'text-slate-700 font-medium' };
    case 'DEAL_DELETED':
      return { label: 'Deal Deleted', category: 'deletions', toneClass: 'text-red-700 font-medium' };
    case 'CONTACT_DELETED':
      return { label: 'Contact Deleted', category: 'deletions', toneClass: 'text-red-700 font-medium' };
    case 'COMPANY_DELETED':
      return { label: 'Company Deleted', category: 'deletions', toneClass: 'text-red-700 font-medium' };
    case 'CONTACTS_EXPORTED':
      return { label: 'Contacts Exported', category: 'exports', toneClass: 'text-blue-700 font-medium' };
    case 'BACKUP_EXPORTED':
      return { label: 'Backup Exported', category: 'exports', toneClass: 'text-emerald-700 font-medium' };
    case 'BACKUP_RESTORED':
      return { label: 'Backup Restored', category: 'exports', toneClass: 'text-amber-700 font-medium' };
    case 'BULK_CONTACTS_IMPORTED':
      return { label: 'Contacts Imported', category: 'imports', toneClass: 'text-indigo-700 font-medium' };
    case 'BULK_COMPANIES_IMPORTED':
      return { label: 'Companies Imported', category: 'imports', toneClass: 'text-indigo-700 font-medium' };
    case 'CONTACTS_MERGED':
      return { label: 'Contacts Merged', category: 'imports', toneClass: 'text-slate-800 font-medium' };
    default:
      return {
        label: action.replace(/_/g, ' '),
        category: 'auth',
        toneClass: 'text-slate-700 font-medium',
      };
  }
}

function getNormalizedPath(): string {
  if (typeof window === 'undefined') return '/';
  return window.location.pathname.replace(/\/+$/, '') || '/';
}

function getByosBadgeMeta(
  provider: StorageProviderId | undefined,
  connected: boolean | undefined
): { label: string; isConnected: boolean; badgeClass: string } {
  if (!connected || !provider || provider === 'none') {
    return {
      label: 'Not Connected',
      isConnected: false,
      badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    };
  }
  switch (provider) {
    case 'google-drive':
      return {
        label: 'Google Drive',
        isConnected: true,
        badgeClass: 'bg-blue-50 text-blue-800 border-blue-200',
      };
    case 'onedrive':
      return {
        label: 'OneDrive (Legacy)',
        isConnected: true,
        badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'dropbox':
      return {
        label: 'Dropbox',
        isConnected: true,
        badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200',
      };
    case 'local-folder':
      return {
        label: 'Local Folder',
        isConnected: true,
        badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    default:
      return {
        label: 'Not Connected',
        isConnected: false,
        badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
      };
  }
}

function getPassStatusMeta(params: {
  effectiveStatus?: string;
  isPlanActive?: boolean;
  authDisabled?: boolean;
  suspended?: boolean;
}): { label: string; badgeClass: string } {
  if (params.authDisabled) {
    return {
      label: 'Auth Disabled',
      badgeClass: 'bg-red-50 text-red-800 border-red-200',
    };
  }
  if (params.suspended || params.effectiveStatus === 'suspended') {
    return {
      label: 'Suspended',
      badgeClass: 'bg-red-50 text-red-800 border-red-200',
    };
  }
  if (params.effectiveStatus === 'refunded') {
    return {
      label: 'Refunded',
      badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    };
  }
  if (params.effectiveStatus === 'active' && params.isPlanActive !== false) {
    return {
      label: 'Active Pass',
      badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    };
  }
  if (params.effectiveStatus === 'expired') {
    return {
      label: 'Expired',
      badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    };
  }
  return {
    label: 'Unactivated',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
  };
}

const PlainNotFound: React.FC = () => (
  <div
    data-testid="master-strict-404"
    className="min-h-screen w-full bg-white text-slate-900 flex items-center justify-center p-6"
  >
    <div className="text-center space-y-1">
      <h1 className="text-4xl font-bold font-mono tracking-tight">404</h1>
      <p className="text-sm text-slate-600">Not Found</p>
    </div>
  </div>
);

export const AdminConsole: React.FC = () => {
  const inMasterContext = useMemo(
    () => (typeof window !== 'undefined' ? isMasterAdminContext() : false),
    []
  );
  const [currentPath, setCurrentPath] = useState<string>(() => getNormalizedPath());
  const isLoginRoute = currentPath === '/login';

  const [authUser, setAuthUser] = useState<User | null>(
    isFirebaseConfigured && auth ? auth.currentUser : null
  );
  const [operatorRole, setOperatorRole] = useState<PlatformOperatorRole | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [unauthorized404, setUnauthorized404] = useState(false);
  const [emailDraft, setEmailDraft] = useState('');
  const [passwordDraft, setPasswordDraft] = useState('');

  // TOTP 2FA Gate state
  const [twoFactorVerified, setTwoFactorVerified] = useState(false);
  const [twoFactorSetupInfo, setTwoFactorSetupInfo] = useState<TwoFactorSetupInfo | null>(null);
  const [loadingTwoFactorSetup, setLoadingTwoFactorSetup] = useState(false);
  const [totpCodeInput, setTotpCodeInput] = useState('');
  const [fallbackSecretInput, setFallbackSecretInput] = useState('');
  const [verifying2fa, setVerifying2fa] = useState(false);
  const [twoFactorError, setTwoFactorError] = useState<string | null>(null);
  const [copiedTotpSecret, setCopiedTotpSecret] = useState(false);

  const [activeTab, setActiveTab] = useState<AdminTab>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // All Users & Plans Control Center state
  const [usersDirectory, setUsersDirectory] = useState<MasterUserDirectoryRow[]>([]);
  const [usersSummary, setUsersSummary] = useState<MasterDirectorySummary | null>(null);
  const [revenueAnalytics, setRevenueAnalytics] = useState<MasterRevenueAnalytics | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [feedbackReports, setFeedbackReports] = useState<ClientFeedbackReport[]>([]);
  const [unreadFeedbackCount, setUnreadFeedbackCount] = useState(0);
  const [loadingFeedback, setLoadingFeedback] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [userPlanFilter, setUserPlanFilter] = useState<string>('all');
  const [userStatusFilter, setUserStatusFilter] = useState<UserStatusFilter>('all');
  const [managingUser, setManagingUser] = useState<MasterUserDirectoryRow | null>(null);
  const [customAddDays, setCustomAddDays] = useState<number>(30);
  const [planActionReason, setPlanActionReason] = useState<string>('');
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Double-confirm 2FA modal state for high-privilege plan actions
  const [pendingPlanModal, setPendingPlanModal] = useState<PendingPlanModalState | null>(null);
  const [modalTotpCode, setModalTotpCode] = useState('');
  const [modalFallbackSecret, setModalFallbackSecret] = useState('');
  const [executingPlanAction, setExecutingPlanAction] = useState(false);
  const [modalActionError, setModalActionError] = useState<string | null>(null);

  const planModalRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: Boolean(pendingPlanModal),
    onClose: () => {
      if (!executingPlanAction) {
        setPendingPlanModal(null);
      }
    },
    returnFocusOnClose: true,
  });

  // Existing oversight collections
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [licenses, setLicenses] = useState<CompanyLicense[]>([]);
  const [announcements, setAnnouncements] = useState<SystemAnnouncement[]>([]);
  const [events, setEvents] = useState<AuditLogEntry[]>([]);
  const [platformAdmins, setPlatformAdmins] = useState<PlatformAdminMember[]>([]);
  const [platformAdminInvites, setPlatformAdminInvites] = useState<PlatformAdminInvite[]>([]);
  const [loadingWorkspaces, setLoadingWorkspaces] = useState(true);
  const [loadingEvents, setLoadingEvents] = useState(true);

  const [newLicenseCompany, setNewLicenseCompany] = useState('');
  const [newLicenseEmail, setNewLicenseEmail] = useState('');
  const [newLicensePlan, setNewLicensePlan] = useState<
    'starter' | 'team' | 'growth' | 'enterprise' | 'custom' | 'free' | 'pro'
  >('team');
  const [newLicenseSeats, setNewLicenseSeats] = useState(10);
  const [newAnnouncementTitle, setNewAnnouncementTitle] = useState('');
  const [newAnnouncementMessage, setNewAnnouncementMessage] = useState('');
  const [newAnnouncementSeverity, setNewAnnouncementSeverity] = useState<'info' | 'warning'>('info');
  const [newAdminInviteEmail, setNewAdminInviteEmail] = useState('');
  const [adminInviteBusy, setAdminInviteBusy] = useState(false);
  const [adminInviteNotice, setAdminInviteNotice] = useState<string | null>(null);
  const [adminInviteError, setAdminInviteError] = useState<string | null>(null);
  const [copiedInviteCode, setCopiedInviteCode] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<ActivityCategory>('all');
  const [workspaceCategoryFilter, setWorkspaceCategoryFilter] =
    useState<WorkspaceCategoryFilter>('all');

  const [selectedWorkspace, setSelectedWorkspace] = useState<Workspace | null>(null);
  const [showHistoricalEntitlements, setShowHistoricalEntitlements] = useState(false);
  const [inspectorStats, setInspectorStats] = useState<WorkspaceInspectorStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);
  const [purgingWorkspaceId, setPurgingWorkspaceId] = useState<string | null>(null);
  const [purgeFeedback, setPurgeFeedback] = useState<{
    workspaceId: string;
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [perfEntries, setPerfEntries] = useState<PerformanceMetricEntry[]>(() =>
    getPerformanceSnapshots()
  );
  const [perfMemory, setPerfMemory] = useState<MemorySample>(() => sampleMemoryUsage());
  const [perfChunks, setPerfChunks] = useState<ChunkSample>(() => sampleLoadedChunks());
  const syncedAnnouncementKeysRef = useRef<Set<string>>(new Set());

  // Strictly Master Admin (admin === true) + verified 2FA session cookie
  const isMasterAdmin = operatorRole === 'master_admin';
  const isAuthorizedOwner = Boolean(
    inMasterContext &&
      authUser &&
      authUser.emailVerified &&
      canOperateMasterConsole(operatorRole) &&
      twoFactorVerified
  );

  usePerformanceMonitor('AdminConsole');

  const refreshPerfMetrics = () => {
    setPerfEntries(getPerformanceSnapshots());
    setPerfMemory(sampleMemoryUsage());
    setPerfChunks(sampleLoadedChunks());
  };

  useEffect(() => {
    if (!isAuthorizedOwner) return;
    refreshPerfMetrics();
    return subscribePerformanceSnapshots(() => {
      setPerfEntries(getPerformanceSnapshots());
      setPerfMemory(sampleMemoryUsage());
      setPerfChunks(sampleLoadedChunks());
    });
  }, [isAuthorizedOwner]);

  const fetchTwoFactorSetup = useCallback(async (user: User) => {
    setLoadingTwoFactorSetup(true);
    try {
      const token = await user.getIdToken();
      const resp = await fetch('/api/master/2fa-setup', {
        method: 'GET',
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.ok) {
        const data = (await resp.json()) as TwoFactorSetupInfo;
        setTwoFactorSetupInfo(data);
      }
    } catch {
      // Non-fatal: user can still enter 6-digit code manually
    } finally {
      setLoadingTwoFactorSetup(false);
    }
  }, []);

  useEffect(() => {
    if (!inMasterContext || !isFirebaseConfigured || !auth) {
      setAuthReady(true);
      return;
    }

    let active = true;
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (!active) return;
      setAuthUser(user);
      setTwoFactorError(null);

      if (!user) {
        setOperatorRole(null);
        setTwoFactorVerified(false);
        setTwoFactorSetupInfo(null);
        setAuthReady(true);
        return;
      }

      if (!user.emailVerified) {
        await fetch('/api/master/session', { method: 'DELETE', credentials: 'include' }).catch(
          () => undefined
        );
        await firebaseSignOut(auth).catch(() => undefined);
        if (!active) return;
        setOperatorRole(null);
        setTwoFactorVerified(false);
        setUnauthorized404(true);
        setAuthReady(true);
        return;
      }

      try {
        const tokenRes = await user.getIdTokenResult();
        if (!active) return;

        if (!isMasterAdminSession(user, tokenRes)) {
          // Strict zero-trust rule: sign out non-master users and show plain 404
          await fetch('/api/master/session', { method: 'DELETE', credentials: 'include' }).catch(
            () => undefined
          );
          await firebaseSignOut(auth).catch(() => undefined);
          if (!active) return;
          setOperatorRole(null);
          setTwoFactorVerified(false);
          setUnauthorized404(true);
          setAuthReady(true);
          return;
        }

        setUnauthorized404(false);
        setOperatorRole('master_admin');

        const token = await user.getIdToken();
        const statusResp = await fetch('/api/master/status', {
          method: 'GET',
          credentials: 'include',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null);

        if (!active) return;

        if (statusResp && statusResp.ok) {
          const statusData = (await statusResp.json().catch(() => null)) as {
            twoFactorVerified?: boolean;
            role?: string;
          } | null;
          if (statusData?.twoFactorVerified && statusData.role === 'master_admin') {
            setTwoFactorVerified(true);
            if (getNormalizedPath() === '/login') {
              const targetUrl = `/${window.location.search}`;
              window.history.replaceState({}, '', targetUrl);
              setCurrentPath('/');
            }
            void fetchTwoFactorSetup(user);
            setAuthReady(true);
            return;
          }
        }

        setTwoFactorVerified(false);
        if (getNormalizedPath() === '/login') {
          await fetchTwoFactorSetup(user);
        }
      } catch {
        if (active) {
          setOperatorRole(null);
          setTwoFactorVerified(false);
        }
      } finally {
        if (active) setAuthReady(true);
      }
    });

    return () => {
      active = false;
      unsub();
    };
  }, [inMasterContext, fetchTwoFactorSetup]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const loadUsersDirectory = useCallback(async () => {
    if (!authUser || !isAuthorizedOwner) return;
    setLoadingUsers(true);
    setUsersError(null);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/users', {
        method: 'GET',
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        users?: MasterUserDirectoryRow[];
        summary?: MasterDirectorySummary;
        revenue?: MasterRevenueAnalytics;
        code?: string;
        error?: string;
      } | null;

      if (resp.status === 401 && data?.code === 'TOTP_REQUIRED') {
        setTwoFactorVerified(false);
        setUsersError(data.error || '2FA session expired. Sign in again via /login.');
        return;
      }

      if (!resp.ok || !data) {
        setUsersError(data?.error || 'Unable to load All Users directory.');
        return;
      }

      const nextUsers = Array.isArray(data.users) ? data.users : [];
      setUsersDirectory(nextUsers);
      setUsersSummary(data.summary || null);
      setRevenueAnalytics(data.revenue || null);
      setManagingUser((prev) =>
        prev ? nextUsers.find((u) => u.uid === prev.uid) ?? prev : null
      );
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : 'Unable to reach Master directory API.');
    } finally {
      setLoadingUsers(false);
    }
  }, [authUser, isAuthorizedOwner]);

  const loadFeedbackReports = useCallback(async () => {
    if (!authUser || !isAuthorizedOwner) return;
    setLoadingFeedback(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/feedback', {
        method: 'GET',
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        reports?: ClientFeedbackReport[];
        unreadCount?: number;
      } | null;
      if (resp.ok && data?.ok) {
        setFeedbackReports(Array.isArray(data.reports) ? data.reports : []);
        setUnreadFeedbackCount(Number(data.unreadCount) || 0);
      }
    } catch {
      // Non-fatal
    } finally {
      setLoadingFeedback(false);
    }
  }, [authUser, isAuthorizedOwner]);

  useEffect(() => {
    if (isAuthorizedOwner) {
      void loadUsersDirectory();
      void loadFeedbackReports();
    } else {
      setUsersDirectory([]);
      setUsersSummary(null);
      setRevenueAnalytics(null);
      setFeedbackReports([]);
      setUnreadFeedbackCount(0);
    }
  }, [isAuthorizedOwner, loadUsersDirectory, loadFeedbackReports]);

  const loadConsoleCollections = useCallback(async () => {
    if (!authReady || !isAuthorizedOwner) {
      setWorkspaces([]);
      setLicenses([]);
      setAnnouncements([]);
      setEvents([]);
      setPlatformAdmins([]);
      setPlatformAdminInvites([]);
      setLoadingWorkspaces(false);
      setLoadingEvents(false);
      return;
    }

    setLoadingWorkspaces(true);
    setLoadingEvents(true);

    const wsQuery = query(
      collection(db, 'workspaces'),
      orderBy('updatedAt', 'desc'),
      limit(500)
    );
    const licensesQuery = query(
      collection(db, 'licenses'),
      orderBy('updatedAt', 'desc'),
      limit(200)
    );
    const annQuery = query(
      collection(db, 'system_announcements'),
      orderBy('createdAt', 'desc'),
      limit(50)
    );
    const adminsQuery = query(collection(db, 'platform_admins'), limit(100));
    const invitesQuery = isMasterAdmin
      ? query(collection(db, 'platform_admin_invites'), limit(100))
      : null;

    const fetchMasterAuditLogs = async (): Promise<
      Array<{ id: string; data: Record<string, unknown> }>
    > => {
      const currentUser = auth.currentUser;
      const idToken = currentUser ? await currentUser.getIdToken() : '';
      if (!idToken) return [];
      const resp = await fetch('/api/firestore/admin/audit-logs', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!resp.ok) {
        throw new Error(`Audit log endpoint returned HTTP ${resp.status}`);
      }
      const rows = (await resp.json().catch(() => [])) as Array<{
        document?: { name?: string; fields?: Record<string, Record<string, unknown>> };
      }>;
      if (!Array.isArray(rows)) return [];
      return rows
        .filter((r) => Boolean(r?.document?.name))
        .map((r) => {
          const name = String(r.document!.name || '');
          const id = name.split('/').pop() || name;
          const fields = r.document!.fields || {};
          const unwrap = (v: Record<string, unknown> | undefined): unknown => {
            if (!v) return undefined;
            if ('stringValue' in v) return v.stringValue;
            if ('integerValue' in v) return Number(v.integerValue);
            if ('doubleValue' in v) return Number(v.doubleValue);
            if ('booleanValue' in v) return Boolean(v.booleanValue);
            if ('timestampValue' in v) return v.timestampValue;
            return undefined;
          };
          const mapped: Record<string, unknown> = {};
          for (const [k, fv] of Object.entries(fields)) {
            mapped[k] = unwrap(fv);
          }
          return { id, data: mapped };
        });
    };

    const results = await Promise.allSettled([
      getDocs(wsQuery),
      getDocs(licensesQuery),
      getDocs(annQuery),
      fetchMasterAuditLogs(),
      getDocs(adminsQuery),
      invitesQuery ? getDocs(invitesQuery) : Promise.resolve(null),
    ]);

    const wsResult = results[0];
    if (wsResult.status === 'fulfilled') {
      const list: Workspace[] = wsResult.value.docs.map((docSnap) => {
        const d = docSnap.data();
        const rawProvider = typeof d.storageProvider === 'string' ? d.storageProvider : 'none';
        const storageConnected = Boolean(
          d.storageConnected === true && rawProvider !== 'none'
        );
        const storageProvider: StorageProviderId =
          storageConnected &&
          (rawProvider === 'google-drive' ||
            rawProvider === 'onedrive' ||
            rawProvider === 'dropbox' ||
            rawProvider === 'local-folder')
            ? rawProvider
            : 'none';
        return {
          id: docSnap.id,
          ownerId: String(d.ownerId || docSnap.id),
          ownerUid: typeof d.ownerUid === 'string' ? d.ownerUid : String(d.ownerId || docSnap.id),
          ownerEmail: String(d.ownerEmail || ''),
          ownerName: String(d.ownerName || 'Workspace Owner'),
          name: String(d.name || 'Unnamed Workspace'),
          industry: String(d.industry || 'General'),
          currency: (d.baseCurrency || d.currency || 'USD') as CurrencyCode,
          baseCurrency: (d.baseCurrency || d.currency || 'USD') as CurrencyCode,
          monthlyGoal: Number(d.monthlyGoal) || 0,
          interfaceMode: d.interfaceMode === 'simple' ? 'simple' : 'complete',
          customStages: Array.isArray(d.customStages) ? d.customStages : [],
          pipelines: Array.isArray(d.pipelines) ? d.pipelines : [],
          customFields: Array.isArray(d.customFields) ? d.customFields : [],
          dashboardLayout: Array.isArray(d.dashboardLayout) ? d.dashboardLayout : [],
          seeded: Boolean(d.seeded),
          companyId: typeof d.companyId === 'string' ? d.companyId : docSnap.id,
          storageProvider,
          storageConnected,
          plan: typeof d.plan === 'string' ? (d.plan as Workspace['plan']) : 'unactivated',
          licenseStatus:
            typeof d.licenseStatus === 'string'
              ? (d.licenseStatus as Workspace['licenseStatus'])
              : 'unactivated',
          licenseExpiresAt: d.licenseExpiresAt ? toDate(d.licenseExpiresAt) : null,
          suspended: Boolean(d.suspended),
          createdAt: toDate(d.createdAt),
          updatedAt: toDate(d.updatedAt),
        };
      });
      setWorkspaces(list);
    } else {
      handleFirestoreError(wsResult.reason, OperationType.LIST, 'workspaces');
    }
    setLoadingWorkspaces(false);

    const licResult = results[1];
    if (licResult.status === 'fulfilled') {
      setLicenses(
        licResult.value.docs.map((docSnap) => {
          const d = docSnap.data();
          return {
            id: docSnap.id,
            companyId: String(d.companyId || docSnap.id),
            companyName: String(d.companyName || ''),
            ownerEmail: String(d.ownerEmail || ''),
            licenseKey: typeof d.licenseKey === 'string' ? d.licenseKey : undefined,
            plan: (d.plan as CompanyLicense['plan']) || 'free',
            status: d.status === 'suspended' ? 'suspended' : 'active',
            seatsLimit: Number(d.seatsLimit) || 5,
            notes: String(d.notes || ''),
            createdAt: toDate(d.createdAt),
            updatedAt: toDate(d.updatedAt),
          };
        })
      );
    } else {
      handleFirestoreError(licResult.reason, OperationType.LIST, 'licenses');
    }

    const annResult = results[2];
    if (annResult.status === 'fulfilled') {
      const items: SystemAnnouncement[] = annResult.value.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          title: String(d.title || ''),
          message: String(d.message || ''),
          severity: d.severity === 'warning' ? 'warning' : 'info',
          active: Boolean(d.active),
          createdAt: toDate(d.createdAt),
          updatedAt: toDate(d.updatedAt),
        };
      });
      setAnnouncements(items);
      if (authUser) {
        for (const ann of items.filter((item) => item.active).slice(0, 5)) {
          const syncKey = `${ann.id}:${ann.active}:${ann.updatedAt.getTime()}`;
          if (!syncedAnnouncementKeysRef.current.has(syncKey)) {
            syncedAnnouncementKeysRef.current.add(syncKey);
            void authUser
              .getIdToken()
              .then((token) =>
                fetch('/api/master/announcements', {
                  method: 'POST',
                  credentials: 'include',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({
                    id: ann.id,
                    title: ann.title,
                    message: ann.message,
                    severity: ann.severity,
                    active: ann.active,
                  }),
                })
              )
              .catch(() => undefined);
          }
        }
      }
    } else {
      handleFirestoreError(annResult.reason, OperationType.LIST, 'system_announcements');
    }

    const eventsResult = results[3];
    if (eventsResult.status === 'fulfilled') {
      const list: AuditLogEntry[] = eventsResult.value.map((docSnap) => {
        const d = docSnap.data;
        return {
          id: docSnap.id,
          ownerId: String(d.ownerId || ''),
          actorEmail: String(d.actorEmail || ''),
          actorName: String(d.actorName || 'User'),
          action: d.action as AuditLogEntry['action'],
          entityType: d.entityType as AuditLogEntry['entityType'],
          entityId: String(d.entityId || ''),
          entityName: String(d.entityName || ''),
          metadata:
            d.metadata && typeof d.metadata === 'object'
              ? (d.metadata as Record<string, string | number | boolean>)
              : {},
          createdAt: toDate(d.createdAt),
        };
      });
      list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      setEvents(list);
    } else {
      handleFirestoreError(eventsResult.reason, OperationType.LIST, 'admin/audit-logs');
    }
    setLoadingEvents(false);

    const adminsResult = results[4];
    if (adminsResult.status === 'fulfilled') {
      const list: PlatformAdminMember[] = adminsResult.value.docs
        .map((docSnap) => {
          const d = docSnap.data();
          return {
            id: docSnap.id,
            uid: String(d.uid || docSnap.id),
            email: String(d.email || ''),
            displayName: String(d.displayName || 'Admin Staff'),
            role: 'admin_staff' as const,
            status: d.status === 'suspended' ? ('suspended' as const) : ('active' as const),
            inviteCode: String(d.inviteCode || ''),
            invitedByUid: String(d.invitedByUid || ''),
            invitedByEmail: String(d.invitedByEmail || ''),
            createdAt: toDate(d.createdAt),
            updatedAt: toDate(d.updatedAt),
          };
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      setPlatformAdmins(list);
    } else {
      handleFirestoreError(adminsResult.reason, OperationType.LIST, 'platform_admins');
    }

    const invitesResult = results[5];
    if (invitesResult.status === 'fulfilled' && invitesResult.value) {
      const list: PlatformAdminInvite[] = invitesResult.value.docs
        .map((docSnap) => {
          const d = docSnap.data();
          return {
            id: docSnap.id,
            code: String(d.code || docSnap.id),
            email: String(d.email || ''),
            role: 'admin_staff' as const,
            status:
              d.status === 'accepted' || d.status === 'revoked'
                ? (d.status as 'accepted' | 'revoked')
                : ('pending' as const),
            invitedByUid: String(d.invitedByUid || ''),
            invitedByEmail: String(d.invitedByEmail || ''),
            acceptedByUid: typeof d.acceptedByUid === 'string' ? d.acceptedByUid : undefined,
            expiresAt: toDate(d.expiresAt),
            createdAt: toDate(d.createdAt),
            updatedAt: toDate(d.updatedAt),
          };
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      setPlatformAdminInvites(list);
    } else if (invitesResult.status === 'rejected') {
      handleFirestoreError(invitesResult.reason, OperationType.LIST, 'platform_admin_invites');
    }
  }, [authReady, isAuthorizedOwner, isMasterAdmin, authUser]);

  useEffect(() => {
    void loadConsoleCollections();
  }, [loadConsoleCollections]);

  const refreshAllConsoleData = useCallback(async () => {
    await Promise.all([
      loadUsersDirectory(),
      loadFeedbackReports(),
      loadConsoleCollections(),
    ]);
  }, [loadUsersDirectory, loadFeedbackReports, loadConsoleCollections]);

  useEffect(() => {
    setShowHistoricalEntitlements(false);
    setLoadingStats(false);
    if (!selectedWorkspace || !isAuthorizedOwner) {
      setInspectorStats(null);
      return;
    }
    // Strict BYOS boundary: CRM business records reside exclusively in customer BYOS, never Firestore.
    setInspectorStats({
      companies: 0,
      contacts: 0,
      deals: 0,
      quotes: 0,
      activities: 0,
    });
  }, [selectedWorkspace, isAuthorizedOwner]);

  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setUnauthorized404(false);
    setAuthBusy(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleEmailSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setUnauthorized404(false);
    setAuthBusy(true);
    try {
      await signInWithEmailAndPassword(auth, emailDraft.trim(), passwordDraft);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Email sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVerify2faLogin = async (e?: React.FormEvent, usePreviewFallback = false) => {
    if (e) e.preventDefault();
    if (!authUser) return;
    setTwoFactorError(null);
    setVerifying2fa(true);
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/verify-2fa', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(totpCodeInput.trim() ? { totpCode: totpCodeInput.trim() } : {}),
          ...(fallbackSecretInput.trim() ? { fallbackSecret: fallbackSecretInput.trim() } : {}),
          ...(usePreviewFallback ? { useSessionFallback: true } : {}),
        }),
      });
      const data = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        twoFactorVerified?: boolean;
        error?: string;
      } | null;

      if (!resp.ok || !data?.twoFactorVerified) {
        setTwoFactorError(data?.error || '2FA verification failed. Check your 6-digit code.');
        return;
      }

      setTotpCodeInput('');
      setFallbackSecretInput('');
      setTwoFactorVerified(true);
      const targetUrl = `/${window.location.search}`;
      window.history.replaceState({}, '', targetUrl);
      setCurrentPath('/');
    } catch (err) {
      setTwoFactorError(err instanceof Error ? err.message : 'Unable to verify 2FA session.');
    } finally {
      setVerifying2fa(false);
    }
  };

  const handleCopyTotpSecret = async () => {
    if (!twoFactorSetupInfo?.suggestedSecret) return;
    try {
      await navigator.clipboard.writeText(twoFactorSetupInfo.suggestedSecret);
      setCopiedTotpSecret(true);
      window.setTimeout(() => setCopiedTotpSecret(false), 2000);
    } catch {
      // Non-fatal clipboard fallback
    }
  };

  const handleSignOut = async () => {
    setAuthError(null);
    setTwoFactorError(null);
    setTwoFactorVerified(false);
    setOperatorRole(null);
    await fetch('/api/master/session', { method: 'DELETE', credentials: 'include' }).catch(
      () => undefined
    );
    await firebaseSignOut(auth);
    const loginUrl = `/login${window.location.search}`;
    window.history.replaceState({}, '', loginUrl);
    setCurrentPath('/login');
  };

  const openManagingUser = (user: MasterUserDirectoryRow) => {
    setManagingUser(user);
    setActionFeedback(null);
    setCustomAddDays(30);
    setPlanActionReason('');
  };

  const openPlanConfirmation = (params: {
    user: MasterUserDirectoryRow;
    action: MasterPlanActionType | 'cancel_entitlement';
    label: string;
    cancelEntitlementId?: string;
    payload: MasterPlanActionPayload | { reason?: string };
  }) => {
    const targetWorkspaceId = params.user.workspaceId || params.user.uid;
    setModalTotpCode('');
    setModalFallbackSecret('');
    setModalActionError(null);
    setPendingPlanModal({
      user: params.user,
      targetWorkspaceId,
      action: params.action,
      label: params.label,
      cancelEntitlementId: params.cancelEntitlementId,
      payload: {
        ...params.payload,
        ...(planActionReason.trim() ? { reason: planActionReason.trim() } : {}),
      },
    });
  };

  const handleConfirmPlanAction = async (e?: React.FormEvent, usePreviewFallback = false) => {
    if (e) e.preventDefault();
    if (!pendingPlanModal || !authUser) return;
    setModalActionError(null);
    setExecutingPlanAction(true);

    try {
      const token = await authUser.getIdToken();
      const isCancelEntitlement =
        pendingPlanModal.action === 'cancel_entitlement' &&
        Boolean(pendingPlanModal.cancelEntitlementId);
      const endpointUrl = isCancelEntitlement
        ? `/api/master/workspaces/${encodeURIComponent(pendingPlanModal.targetWorkspaceId)}/entitlements/${encodeURIComponent(pendingPlanModal.cancelEntitlementId!)}/cancel`
        : `/api/master/workspaces/${encodeURIComponent(pendingPlanModal.targetWorkspaceId)}/plan-action`;
      const resp = await fetch(endpointUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...pendingPlanModal.payload,
          ...(modalTotpCode.trim() ? { totpCode: modalTotpCode.trim() } : {}),
          ...(modalFallbackSecret.trim() ? { fallbackSecret: modalFallbackSecret.trim() } : {}),
          ...(usePreviewFallback ? { useSessionFallback: true } : {}),
        }),
      });

      const data = (await resp.json().catch(() => null)) as
        | (Partial<MasterPlanActionResult> & { error?: string; code?: string })
        | null;

      if (resp.status === 401 && data?.code === 'TOTP_REQUIRED') {
        setTwoFactorVerified(false);
        setModalActionError(data.error || 'Master session expired. Please verify 2FA login again.');
        return;
      }

      if (!resp.ok) {
        setModalActionError(data?.error || 'Action failed. Verify your 6-digit code.');
        return;
      }

      setActionFeedback({
        type: 'success',
        message: `${pendingPlanModal.label} applied cleanly to ${pendingPlanModal.user.email || pendingPlanModal.user.uid}.`,
      });
      setPendingPlanModal(null);
      setModalTotpCode('');
      setModalFallbackSecret('');
      await Promise.all([loadUsersDirectory(), loadConsoleCollections()]);
    } catch (err) {
      setModalActionError(err instanceof Error ? err.message : 'Unable to execute action.');
    } finally {
      setExecutingPlanAction(false);
    }
  };

  const handleToggleWorkspaceSuspension = async (ws: Workspace) => {
    if (!isAuthorizedOwner) return;
    try {
      await updateDoc(doc(db, 'workspaces', ws.id), {
        suspended: !ws.suspended,
        updatedAt: serverTimestamp(),
      });
      setSelectedWorkspace((prev) => (prev && prev.id === ws.id ? { ...prev, suspended: !ws.suspended } : prev));
      void loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `workspaces/${ws.id}`);
    }
  };

  const handlePurgeWorkspaceSeededData = async (workspaceId: string) => {
    if (!isMasterAdmin || !authUser || purgingWorkspaceId) return;
    setPurgingWorkspaceId(workspaceId);
    setPurgeFeedback(null);
    try {
      let summary: PurgeSeededSummary | null = null;
      try {
        const token = await authUser.getIdToken();
        const resp = await fetch(`/api/master/workspaces/${encodeURIComponent(workspaceId)}/purge-seeded`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
        if (resp.ok) {
          const data = (await resp.json().catch(() => null)) as
            | (Partial<PurgeSeededSummary> & { summary?: PurgeSeededSummary })
            | null;
          if (data?.summary) {
            summary = data.summary;
          } else if (data && typeof data.totalDeleted === 'number') {
            summary = {
              workspaceId,
              deletedByCollection:
                data.deletedByCollection || createEmptyPurgeSummary(workspaceId).deletedByCollection,
              removedFileLinksCount: Number(data.removedFileLinksCount) || 0,
              totalDeleted: data.totalDeleted,
              workspaceSeededCleared: Boolean(data.workspaceSeededCleared),
            };
          }
        }
      } catch {
        // Fallback below when Admin SDK credentials are absent in preview
      }

      if (!summary) {
        summary = createEmptyPurgeSummary(workspaceId);
        const wsRef = doc(db, 'workspaces', workspaceId);
        const wsSnap = await getDoc(wsRef);
        const wsData = wsSnap.exists() ? wsSnap.data() : {};
        const existingLinks = Array.isArray(wsData.fileLinks) ? wsData.fileLinks : [];
        const cleanedLinks = existingLinks.filter((link) => {
          if (link && typeof link === 'object' && isDemoVaultFileLink(link as Record<string, unknown>)) {
            summary!.removedFileLinksCount += 1;
            return false;
          }
          return true;
        });

        if (wsData.seeded === true || summary.removedFileLinksCount > 0) {
          await updateDoc(wsRef, {
            seeded: false,
            ...(summary.removedFileLinksCount > 0 ? { fileLinks: cleanedLinks } : {}),
            updatedAt: serverTimestamp(),
          });
          summary.workspaceSeededCleared = true;
        }
      }

      setSelectedWorkspace((prev) => (prev && prev.id === workspaceId ? { ...prev, seeded: false } : prev));
      if (selectedWorkspace && selectedWorkspace.id === workspaceId) {
        setInspectorStats({
          companies: 0,
          contacts: 0,
          deals: 0,
          quotes: 0,
          activities: 0,
        });
      }

      const msg = `Purged ${summary.totalDeleted} seeded CRM records and ${summary.removedFileLinksCount} sample links cleanly.`;
      setPurgeFeedback({ workspaceId, type: 'success', message: msg });
      setActionFeedback({ type: 'success', message: msg });
      void loadConsoleCollections();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to purge seeded records.';
      setPurgeFeedback({ workspaceId, type: 'error', message: msg });
      setActionFeedback({ type: 'error', message: msg });
    } finally {
      setPurgingWorkspaceId(null);
    }
  };

  const generateLicenseKey = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(12);
    window.crypto.getRandomValues(bytes);
    const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    return `VYL-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
  };

  const syncAnnouncementToServer = async (payload: {
    id?: string;
    title: string;
    message: string;
    severity: 'info' | 'warning';
    active: boolean;
  }): Promise<boolean> => {
    if (!authUser) return false;
    try {
      const token = await authUser.getIdToken();
      const resp = await fetch('/api/master/announcements', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      return resp.ok;
    } catch {
      return false;
    }
  };

  const handleCreateLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthorizedOwner || !newLicenseCompany.trim() || !newLicenseEmail.trim()) return;
    try {
      const companyId = `cmp_${Date.now()}`;
      const licenseKey = generateLicenseKey();
      await addDoc(collection(db, 'licenses'), {
        companyId,
        companyName: newLicenseCompany.trim().slice(0, 160),
        ownerEmail: newLicenseEmail.trim().slice(0, 200),
        licenseKey,
        plan: newLicensePlan,
        status: 'active',
        seatsLimit: Math.max(1, Number(newLicenseSeats) || 5),
        notes: 'Provisioned via Master Admin',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setNewLicenseCompany('');
      setNewLicenseEmail('');
      await loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'licenses');
    }
  };

  const handleToggleLicenseStatus = async (lic: CompanyLicense) => {
    if (!isAuthorizedOwner) return;
    try {
      await updateDoc(doc(db, 'licenses', lic.id), {
        status: lic.status === 'active' ? 'suspended' : 'active',
        updatedAt: serverTimestamp(),
      });
      await loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `licenses/${lic.id}`);
    }
  };

  const handleCreateAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthorizedOwner || !newAnnouncementTitle.trim() || !newAnnouncementMessage.trim()) return;
    try {
      const cleanTitle = newAnnouncementTitle.trim().slice(0, 160);
      const cleanMessage = newAnnouncementMessage.trim().slice(0, 2000);
      const docRef = await addDoc(collection(db, 'system_announcements'), {
        title: cleanTitle,
        message: cleanMessage,
        severity: newAnnouncementSeverity,
        active: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await syncAnnouncementToServer({
        id: docRef.id,
        title: cleanTitle,
        message: cleanMessage,
        severity: newAnnouncementSeverity,
        active: true,
      });
      setNewAnnouncementTitle('');
      setNewAnnouncementMessage('');
      setActionFeedback({
        type: 'success',
        message: `Published announcement "${cleanTitle}" to all customer workspaces.`,
      });
      await loadConsoleCollections();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to publish announcement.',
      });
      handleFirestoreError(err, OperationType.CREATE, 'system_announcements');
    }
  };

  const handleToggleAnnouncementActive = async (ann: SystemAnnouncement) => {
    if (!isAuthorizedOwner) return;
    const nextActive = !ann.active;
    try {
      await updateDoc(doc(db, 'system_announcements', ann.id), {
        active: nextActive,
        updatedAt: serverTimestamp(),
      });
      await syncAnnouncementToServer({
        id: ann.id,
        title: ann.title,
        message: ann.message,
        severity: ann.severity,
        active: nextActive,
      });
      setActionFeedback({
        type: 'success',
        message: nextActive
          ? `Activated announcement "${ann.title}".`
          : `Paused announcement "${ann.title}".`,
      });
      await loadConsoleCollections();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to update announcement.',
      });
      handleFirestoreError(err, OperationType.UPDATE, `system_announcements/${ann.id}`);
    }
  };

  const handleDeleteAnnouncement = async (ann: SystemAnnouncement) => {
    if (!isAuthorizedOwner) return;
    try {
      await deleteDoc(doc(db, 'system_announcements', ann.id));
      if (authUser) {
        const token = await authUser.getIdToken();
        await fetch(`/api/master/announcements/${encodeURIComponent(ann.id)}`, {
          method: 'DELETE',
          credentials: 'include',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }).catch(() => undefined);
      }
      setActionFeedback({
        type: 'success',
        message: `Deleted announcement "${ann.title}".`,
      });
      await loadConsoleCollections();
    } catch (err) {
      setActionFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to delete announcement.',
      });
      handleFirestoreError(err, OperationType.DELETE, `system_announcements/${ann.id}`);
    }
  };

  const generatePlatformInviteCode = () => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(8);
    window.crypto.getRandomValues(bytes);
    const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    return `KSTA-${chars}`;
  };

  const handleCreateAdminInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminInviteError(null);
    setAdminInviteNotice(null);
    if (!canInviteOrDeletePlatformAdmins(operatorRole) || !authUser) {
      setAdminInviteError('Only Master Admin can create Admin Staff invitations.');
      return;
    }
    const cleanEmail = newAdminInviteEmail.trim().toLowerCase().slice(0, 200);
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setAdminInviteError('Enter a valid email address for the Admin Staff invite.');
      return;
    }
    setAdminInviteBusy(true);
    try {
      const code = generatePlatformInviteCode();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await setDoc(doc(db, 'platform_admin_invites', code), {
        code,
        email: cleanEmail,
        role: 'admin_staff',
        status: 'pending',
        invitedByUid: authUser.uid,
        invitedByEmail: (authUser.email || 'master@veylo-crm.local').toLowerCase().slice(0, 200),
        expiresAt: Timestamp.fromDate(expiresAt),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setNewAdminInviteEmail('');
      setAdminInviteNotice(`Created single-use Admin Staff invite ${code} for ${cleanEmail}.`);
      await loadConsoleCollections();
    } catch (err) {
      setAdminInviteError(err instanceof Error ? err.message : 'Unable to create Admin Staff invite.');
      handleFirestoreError(err, OperationType.CREATE, 'platform_admin_invites');
    } finally {
      setAdminInviteBusy(false);
    }
  };

  const handleCopyPlatformInviteLink = async (code: string) => {
    const inviteUrl = `${window.location.origin}/signup?platformInvite=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedInviteCode(code);
      window.setTimeout(() => {
        setCopiedInviteCode((curr) => (curr === code ? null : curr));
      }, 2500);
    } catch {
      setAdminInviteNotice(`Share this invite link: ${inviteUrl}`);
    }
  };

  const handleRevokeAdminInvite = async (inv: PlatformAdminInvite) => {
    if (!canInviteOrDeletePlatformAdmins(operatorRole)) return;
    try {
      await updateDoc(doc(db, 'platform_admin_invites', inv.code), {
        status: 'revoked',
        updatedAt: serverTimestamp(),
      });
      await loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `platform_admin_invites/${inv.code}`);
    }
  };

  const handleDeleteAdminInvite = async (inv: PlatformAdminInvite) => {
    if (!canInviteOrDeletePlatformAdmins(operatorRole)) return;
    try {
      await deleteDoc(doc(db, 'platform_admin_invites', inv.code));
      await loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `platform_admin_invites/${inv.code}`);
    }
  };

  const handleToggleAdminStaffStatus = async (member: PlatformAdminMember) => {
    if (!canInviteOrDeletePlatformAdmins(operatorRole)) return;
    try {
      await updateDoc(doc(db, 'platform_admins', member.uid), {
        status: member.status === 'active' ? 'suspended' : 'active',
        updatedAt: serverTimestamp(),
      });
      await loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `platform_admins/${member.uid}`);
    }
  };

  const handleDeleteAdminStaffMember = async (member: PlatformAdminMember) => {
    if (!canInviteOrDeletePlatformAdmins(operatorRole)) return;
    try {
      await deleteDoc(doc(db, 'platform_admins', member.uid));
      await loadConsoleCollections();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `platform_admins/${member.uid}`);
    }
  };

  const kpis = useMemo(() => {
    const now = Date.now();
    const oneDayMs = 24 * 60 * 60 * 1000;
    const sevenDaysMs = 7 * oneDayMs;

    const active24h = workspaces.filter((w) => now - w.updatedAt.getTime() <= oneDayMs).length;

    const verifiedFromDirectory = usersDirectory.filter((u) => u.emailVerified);
    const verified7dFromDirectory = verifiedFromDirectory.filter(
      (u) => u.createdAt && now - new Date(u.createdAt).getTime() <= sevenDaysMs
    ).length;
    const signups7dFallback = events.filter(
      (ev) => ev.action === 'USER_SIGNED_UP' && now - ev.createdAt.getTime() <= sevenDaysMs
    ).length;

    const verifiedTotal =
      usersSummary?.verifiedTotal ??
      (usersDirectory.length > 0 ? verifiedFromDirectory.length : signups7dFallback);
    const verified7d =
      usersSummary?.verified7d ??
      (usersDirectory.length > 0 ? verified7dFromDirectory : signups7dFallback);

    const storageBreakdown = {
      notConnected: workspaces.filter(
        (w) => !w.storageConnected || !w.storageProvider || w.storageProvider === 'none'
      ).length,
      googleDrive: workspaces.filter(
        (w) => w.storageConnected === true && w.storageProvider === 'google-drive'
      ).length,
      oneDrive: workspaces.filter(
        (w) => w.storageConnected === true && w.storageProvider === 'onedrive'
      ).length,
      dropbox: workspaces.filter(
        (w) => w.storageConnected === true && w.storageProvider === 'dropbox'
      ).length,
      localFolder: workspaces.filter(
        (w) => w.storageConnected === true && w.storageProvider === 'local-folder'
      ).length,
    };

    const byosConnectedTotal =
      storageBreakdown.googleDrive +
      storageBreakdown.oneDrive +
      storageBreakdown.dropbox +
      storageBreakdown.localFolder;

    return {
      totalWorkspaces: workspaces.length,
      active24h,
      verifiedTotal,
      verified7d,
      totalEvents: events.length,
      storageBreakdown,
      byosConnectedTotal,
      activeNoticesCount: announcements.filter((a) => a.active).length,
    };
  }, [workspaces, events, usersDirectory, usersSummary, announcements]);

  const directoryByWorkspaceId = useMemo(() => {
    const map = new Map<string, MasterUserDirectoryRow>();
    for (const u of usersDirectory) {
      if (u.workspaceId && u.membershipRole !== 'company_staff') {
        map.set(u.workspaceId, u);
      }
    }
    for (const u of usersDirectory) {
      if (u.workspaceId && !map.has(u.workspaceId)) {
        map.set(u.workspaceId, u);
      }
    }
    return map;
  }, [usersDirectory]);

  const filteredDirectoryUsers = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    return usersDirectory.filter((u) => {
      if (userPlanFilter !== 'all' && u.planId !== userPlanFilter) {
        return false;
      }
      if (userStatusFilter === 'active' && !u.isPlanActive) return false;
      if (
        userStatusFilter === 'expiring_7d' &&
        !(u.isPlanActive && u.daysRemaining !== null && u.daysRemaining <= 7)
      ) {
        return false;
      }
      if (
        userStatusFilter === 'expiring_30d' &&
        !(u.isPlanActive && u.daysRemaining !== null && u.daysRemaining <= 30)
      ) {
        return false;
      }
      if (
        userStatusFilter === 'expired' &&
        u.effectiveStatus !== 'expired' &&
        u.effectiveStatus !== 'unactivated'
      ) {
        return false;
      }
      if (userStatusFilter === 'suspended' && u.effectiveStatus !== 'suspended') return false;
      if (userStatusFilter === 'refunded' && u.effectiveStatus !== 'refunded') return false;
      if (userStatusFilter === 'auth_disabled' && !u.authDisabled) return false;

      if (q) {
        const hay = `${u.email} ${u.displayName} ${u.uid} ${u.workspaceName || ''} ${u.workspaceId || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [usersDirectory, userPlanFilter, userStatusFilter, debouncedQuery]);

  const filteredWorkspaces = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    return workspaces.filter((w) => {
      const flags = directoryByWorkspaceId.get(w.id)?.workspaceCategoryFlags;
      if (workspaceCategoryFilter === 'monthly' && !flags?.hasMonthlyPass) return false;
      if (workspaceCategoryFilter === 'multi_year' && !flags?.hasMultiYearPass) return false;
      if (workspaceCategoryFilter === 'extra_seats' && !flags?.hasExtraSeats) return false;
      if (workspaceCategoryFilter === 'free_giveaways' && !flags?.hasFreeGiveaway) return false;

      if (q) {
        const hay = `${w.ownerName} ${w.ownerEmail} ${w.name} ${w.industry} ${w.id}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [workspaces, debouncedQuery, workspaceCategoryFilter, directoryByWorkspaceId]);

  const filteredEvents = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    return events.filter((ev) => {
      const display = getActionDisplay(ev.action);
      if (categoryFilter !== 'all' && display.category !== categoryFilter) {
        return false;
      }
      if (
        q &&
        !`${ev.actorName} ${ev.actorEmail} ${ev.action} ${ev.entityName} ${ev.ownerId}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [events, categoryFilter, debouncedQuery]);

  const selectedWorkspaceEvents = useMemo(() => {
    if (!selectedWorkspace) return [];
    return events.filter((ev) => ev.ownerId === selectedWorkspace.id).slice(0, 30);
  }, [events, selectedWorkspace]);

  const packBreakdownItems = useMemo(() => {
    const packCounts = usersSummary?.subscriberPackCounts ?? {
      monthly30d: usersDirectory.filter((u) => u.isPlanActive && u.planId === 'custom').length,
      starter: usersDirectory.filter((u) => u.isPlanActive && u.planId === 'starter').length,
      team: usersDirectory.filter((u) => u.isPlanActive && u.planId === 'team').length,
      growth: usersDirectory.filter((u) => u.isPlanActive && u.planId === 'growth').length,
      enterprise: usersDirectory.filter((u) => u.isPlanActive && u.planId === 'enterprise').length,
      freeGiveaways: usersDirectory.filter((u) => u.workspaceCategoryFlags?.hasFreeGiveaway).length,
    };
    return [
      { id: 'monthly30d', label: '30-Day Pass', value: packCounts.monthly30d, tone: 'text-blue-600' },
      { id: 'starter', label: 'Starter (1-Yr)', value: packCounts.starter, tone: 'text-slate-900' },
      { id: 'team', label: 'Small Team (2-Yr)', value: packCounts.team, tone: 'text-slate-900' },
      { id: 'growth', label: 'Growing Co. (2-Yr)', value: packCounts.growth, tone: 'text-slate-900' },
      { id: 'enterprise', label: 'Enterprise (2-Yr)', value: packCounts.enterprise, tone: 'text-blue-700' },
      { id: 'freeGiveaways', label: 'Free Giveaways', value: packCounts.freeGiveaways, tone: 'text-emerald-700' },
    ];
  }, [usersSummary, usersDirectory]);

  // STRICT ZERO-TRUST GATE
  if (!inMasterContext) {
    return <PlainNotFound />;
  }

  if (authReady && unauthorized404) {
    return <PlainNotFound />;
  }

  if (authReady && !isLoginRoute && !isAuthorizedOwner) {
    return <PlainNotFound />;
  }

  // Minimal /login Sign-In & 2FA Gate (only rendered on /login)
  if (!isAuthorizedOwner) {
    if (!authReady) {
      return (
        <div className="min-h-screen w-full bg-slate-50 dark:bg-[#090D16] flex items-center justify-center p-6">
          <div className="w-full max-w-md h-64 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-6" />
        </div>
      );
    }

    if (!authUser) {
      return (
        <div className="min-h-screen w-full bg-slate-50 dark:bg-[#090D16] flex items-center justify-center p-6">
          <div
            data-testid="master-login-card"
            className="w-full max-w-md bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-6 space-y-5 shadow-xs"
          >
            <div className="space-y-2">
              <BrandLogo theme="light" size="md" wordmarkText="Veylo" />
              <h1 className="text-lg font-semibold text-slate-900 dark:text-[#F8FAFC] font-display pt-1">
                Master Admin Sign In
              </h1>
              <p className="text-xs text-slate-500 dark:text-[#94A3B8]">
                Sign in with your verified Master Admin account to proceed to Authenticator 2FA verification.
              </p>
            </div>

            {authError && (
              <div className="p-3 bg-red-50 dark:bg-[#4C0519]/50 border border-red-200 dark:border-[#9F1239] rounded-lg text-xs text-red-800 dark:text-[#FDA4AF]">
                {authError}
              </div>
            )}

            <button
              type="button"
              data-testid="master-google-signin-btn"
              disabled={authBusy}
              onClick={handleGoogleSignIn}
              className="w-full h-10 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-[#3B82F6] dark:text-[#090D16] dark:hover:bg-[#60A5FA] disabled:opacity-60 rounded-lg cursor-pointer"
            >
              {authBusy ? 'Signing in...' : 'Sign In with Google'}
            </button>

            <div className="border-t border-slate-200 dark:border-[#1E293B] pt-4">
              <form onSubmit={handleEmailSignIn} className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-[#CBD5E1] mb-1">
                    Email
                  </label>
                  <input
                    type="email"
                    required
                    value={emailDraft}
                    onChange={(e) => setEmailDraft(e.target.value)}
                    className="w-full h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-900 dark:text-[#F8FAFC] focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-[#CBD5E1] mb-1">
                    Password
                  </label>
                  <input
                    type="password"
                    required
                    value={passwordDraft}
                    onChange={(e) => setPasswordDraft(e.target.value)}
                    className="w-full h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-900 dark:text-[#F8FAFC] focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                  />
                </div>
                <button
                  type="submit"
                  disabled={authBusy}
                  className="w-full h-9 px-4 text-xs font-medium text-slate-800 dark:text-[#F8FAFC] bg-slate-100 dark:bg-[#161F30] hover:bg-slate-200 dark:hover:bg-[#1E293B] rounded-lg cursor-pointer"
                >
                  Sign In with Email
                </button>
              </form>
            </div>
          </div>
        </div>
      );
    }

    // Signed in with verified admin === true -> Mandatory Authenticator App TOTP 2FA Gate
    return (
      <div className="min-h-screen w-full bg-slate-50 dark:bg-[#090D16] flex items-center justify-center p-6">
        <div
          data-testid="master-2fa-gate"
          className="w-full max-w-lg bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-6 space-y-5 shadow-xs"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-[#6EE7B7]">
                <ShieldCheck className="w-4 h-4" />
                <span>Master Admin Verified · {authUser.email}</span>
              </div>
              <h1 className="text-lg font-semibold text-slate-900 dark:text-[#F8FAFC] font-display">
                Authenticator 2FA Verification
              </h1>
              <p className="text-xs text-slate-500 dark:text-[#94A3B8]">
                Enter the 6-digit code from Google Authenticator or Authy before issuing your Master Admin session cookie.
              </p>
            </div>
            <button
              type="button"
              onClick={handleSignOut}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-[#CBD5E1] hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-[#161F30] rounded-lg shrink-0 cursor-pointer"
            >
              Sign Out
            </button>
          </div>

          {twoFactorError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
              {twoFactorError}
            </div>
          )}

          {loadingTwoFactorSetup ? (
            <div className="p-4 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-xs text-[#64748B] dark:text-[#94A3B8]">
              Checking 2FA configuration...
            </div>
          ) : (
            twoFactorSetupInfo &&
            !twoFactorSetupInfo.configured && (
              <div
                data-testid="master-2fa-setup-helper"
                className="p-4 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3"
              >
                <div className="flex items-start gap-2.5">
                  <KeyRound className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                  <div className="space-y-1 text-xs text-amber-950">
                    <p className="font-semibold">
                      1-Time Authenticator Setup (MASTER_TOTP_SECRET not set yet)
                    </p>
                    <p className="text-amber-900">
                      Scan this QR code in Google Authenticator / Authy, verify a 6-digit code below, and save this Base32 secret as <code className="font-mono font-semibold">MASTER_TOTP_SECRET</code> in Coolify <code className="font-mono">.env</code>.
                    </p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-center gap-4">
                  {twoFactorSetupInfo.qrDataUrl && (
                    <img
                      src={twoFactorSetupInfo.qrDataUrl}
                      alt="Veylo Master Admin 2FA QR Code"
                      className="w-36 h-36 border border-amber-200 rounded-lg bg-white p-1.5 shrink-0"
                    />
                  )}
                  <div className="flex-1 min-w-0 space-y-2 w-full">
                    <label className="block text-[11px] font-medium text-amber-900 uppercase tracking-wide">
                      Base32 Secret Key
                    </label>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-white border border-amber-200 rounded-lg text-slate-900 break-all">
                        {twoFactorSetupInfo.suggestedSecret}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopyTotpSecret()}
                        className="px-2.5 py-1.5 text-xs font-medium text-amber-900 bg-white border border-amber-300 hover:bg-amber-100 rounded-lg inline-flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        {copiedTotpSecret ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedTotpSecret ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )
          )}

          <form onSubmit={(e) => void handleVerify2faLogin(e, false)} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                6-Digit Authenticator Code
              </label>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                data-testid="master-2fa-code-input"
                value={totpCodeInput}
                onChange={(e) => setTotpCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                className="w-full h-11 px-3 text-base tracking-[0.35em] text-center font-mono tabular-nums bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
              />
            </div>

            {twoFactorSetupInfo && !twoFactorSetupInfo.configured && (
              <div className="space-y-2 border-t border-slate-200 pt-3">
                {twoFactorSetupInfo.hasSessionSecret ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Or Master Session Secret Fallback (only while MASTER_TOTP_SECRET is unset)
                    </label>
                    <input
                      type="password"
                      value={fallbackSecretInput}
                      onChange={(e) => setFallbackSecretInput(e.target.value)}
                      placeholder="Enter MASTER_SESSION_SECRET"
                      className="w-full h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={verifying2fa}
                    onClick={() => void handleVerify2faLogin(undefined, true)}
                    className="w-full h-9 px-4 text-xs font-medium text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg cursor-pointer"
                  >
                    Continue with Local Preview Fallback (No TOTP/Session Secret Configured)
                  </button>
                )}
              </div>
            )}

            <button
              type="submit"
              data-testid="master-verify-2fa-btn"
              disabled={verifying2fa}
              className="w-full h-10 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer"
            >
              {verifying2fa ? 'Verifying 2FA...' : 'Verify & Enter Master Console'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const primarySidebarItems: Array<{
    id: AdminTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'accounts', label: 'Workspaces & Plans', icon: Building2 },
    {
      id: 'feedback',
      label: 'Feedback',
      icon: MessageSquare,
      badge: unreadFeedbackCount > 0 ? unreadFeedbackCount : undefined,
    },
    { id: 'announcements', label: 'Announcements', icon: Megaphone },
    { id: 'activity', label: 'Audit Logs', icon: History },
  ];

  const secondaryToolItems: Array<{
    id: AdminTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'users', label: 'User Accounts', icon: Users },
    { id: 'ai', label: 'Veylo AI Operations', icon: Sparkles },
    { id: 'licenses', label: 'Licenses', icon: KeyRound },
    { id: 'team', label: 'Admin Team', icon: UserPlus },
    { id: 'integrations', label: 'Tally Support', icon: LifeBuoy },
    { id: 'performance', label: 'Performance', icon: ActivityIcon },
  ];

  const tabHeaderMeta: Record<AdminTab, { title: string; subtitle: string }> = {
    overview: {
      title: 'Executive Overview',
      subtitle: 'Net revenue health, subscriber packs, and active customer workspaces',
    },
    accounts: {
      title: 'Workspaces & Plans',
      subtitle: 'Filter by billing category, audit BYOS storage, and inspect full pass queues',
    },
    users: {
      title: 'User Accounts Directory',
      subtitle: 'Manage Firebase Auth verification, seat allocations, and 1-click giveaways',
    },
    ai: {
      title: 'Veylo AI Operations',
      subtitle: 'Queue telemetry, emergency global pause, and audited bonus AI request gifts',
    },
    feedback: {
      title: 'Customer Feedback & Bug Bounty',
      subtitle: 'Triage bug reports and grant verified 30-day rewards',
    },
    announcements: {
      title: 'System Announcements',
      subtitle: 'Publish live operational banners across customer CRM workspaces',
    },
    activity: {
      title: 'Platform Audit Logs',
      subtitle: 'Immutable log of auth, workspace, export, and admin lifecycle events',
    },
    licenses: {
      title: 'Company Licenses',
      subtitle: 'Issue and monitor enterprise seat allocations and license keys',
    },
    team: {
      title: 'Admin Team & 2FA Access',
      subtitle: 'Restricted Master Console operator directory and legacy invitations',
    },
    integrations: {
      title: 'Tally Support & Integrations',
      subtitle: 'Edit runtime Tally Support form URL, prefill keys, and embed configuration without rebuilds',
    },
    performance: {
      title: 'Runtime Performance',
      subtitle: 'Component mount telemetry, lazy chunk counts, and virtual DOM savings',
    },
  };

  const renderSidebarRail = (isMobile: boolean) => (
    <div className="h-full w-64 bg-white border-r border-slate-200 flex flex-col select-none">
      <div className="h-16 px-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
        <BrandLogo
          theme="light"
          size="md"
          wordmarkText="Veylo"
          subtitle="Master Console"
          className="min-w-0"
        />
        {isMobile && (
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close sidebar"
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <nav className="flex-1 min-h-0 overflow-y-auto px-3 py-4 space-y-5">
        <div>
          <p className="px-2.5 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Executive
          </p>
          <div className="space-y-0.5">
            {primarySidebarItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`master-nav-${item.id}`}
                  onClick={() => {
                    setActiveTab(item.id);
                    if (isMobile) setMobileNavOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-blue-50 dark:bg-[#172554] text-blue-600 dark:text-[#93C5FD] font-semibold'
                      : 'text-slate-600 dark:text-[#94A3B8] hover:bg-slate-50 dark:hover:bg-[#161F30] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon
                      className={`w-4 h-4 shrink-0 ${
                        isActive ? 'text-blue-600 dark:text-[#93C5FD]' : 'text-slate-400 dark:text-[#64748B]'
                      }`}
                    />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.badge !== undefined && (
                    <span className="px-1.5 py-0.5 rounded-md text-[11px] font-mono tabular-nums font-semibold bg-amber-100 dark:bg-[#451A03] text-amber-800 dark:text-[#FCD34D] shrink-0">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="pt-4 border-t border-slate-200 dark:border-[#1E293B]">
          <p className="px-2.5 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-[#64748B]">
            Admin Tools
          </p>
          <div className="space-y-0.5">
            {secondaryToolItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`master-nav-${item.id}`}
                  onClick={() => {
                    setActiveTab(item.id);
                    if (isMobile) setMobileNavOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-blue-50 dark:bg-[#172554] text-blue-600 dark:text-[#93C5FD] font-semibold'
                      : 'text-slate-600 dark:text-[#94A3B8] hover:bg-slate-50 dark:hover:bg-[#161F30] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isActive ? 'text-blue-600 dark:text-[#93C5FD]' : 'text-slate-400 dark:text-[#64748B]'
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </nav>

      {/* Master Admin Profile Footer */}
      <div className="p-3 border-t border-slate-200 dark:border-[#1E293B] bg-slate-50/70 dark:bg-[#0B101B] shrink-0 space-y-2">
        <div className="flex items-center gap-2.5 px-1">
          <div className="w-8 h-8 rounded-lg bg-blue-600 text-white text-xs font-bold flex items-center justify-center shrink-0">
            {(authUser?.displayName || authUser?.email || 'MA').slice(0, 2).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] truncate">
              {authUser?.displayName || 'Master Admin'}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] truncate font-mono">
              {authUser?.email || 'Verified 2FA'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleSignOut}
          className="w-full h-8 px-3 text-xs font-medium text-slate-700 dark:text-[#F8FAFC] bg-white dark:bg-[#0F1623] hover:bg-slate-100 dark:hover:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5 text-slate-500 dark:text-[#94A3B8]" />
          <span>Sign Out</span>
        </button>
      </div>
    </div>
  );

  const renderWorkspacesTableSection = () => (
    <div className="space-y-4">
      <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div
          data-testid="workspaces-category-filters"
          className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-[#161F30] rounded-lg"
        >
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'monthly', label: 'Monthly (30-Day)' },
              { id: 'multi_year', label: 'Multi-Year (1–2 Year)' },
              { id: 'extra_seats', label: 'Extra Seats' },
              { id: 'free_giveaways', label: 'Free Giveaways' },
            ] as { id: WorkspaceCategoryFilter; label: string }[]
          ).map((cat) => (
            <button
              key={cat.id}
              type="button"
              data-testid={`workspace-filter-${cat.id}`}
              onClick={() => setWorkspaceCategoryFilter(cat.id)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                workspaceCategoryFilter === cat.id
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
              }`}
            >
              {cat.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-[#94A3B8]">
            Showing {filteredWorkspaces.length} of {workspaces.length} workspaces
          </span>
          <button
            type="button"
            onClick={() => setActiveTab('users')}
            className="text-xs font-semibold text-blue-600 dark:text-[#93C5FD] hover:text-blue-700 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
          >
            All User Accounts &rarr;
          </button>
        </div>
      </div>

      <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
        <VirtualizedTable
          items={filteredWorkspaces}
          getRowKey={(w) => w.id}
          estimateSize={66}
          colSpan={6}
          resetScrollKey={`${workspaceCategoryFilter}:${debouncedQuery}`}
          dataTestId="admin-workspaces-table"
          header={
            <tr className="bg-slate-50 dark:bg-[#161F30] border-b border-slate-200 dark:border-[#1E293B] text-[11px] uppercase tracking-wide font-semibold text-slate-500 dark:text-[#94A3B8]">
              <th className="py-3 px-4">Owner</th>
              <th className="py-3 px-4">Workspace &amp; Category</th>
              <th className="py-3 px-4">BYOS Storage</th>
              <th className="py-3 px-4">Pass Status</th>
              <th className="py-3 px-4">Last Updated</th>
              <th className="py-3 px-4 text-right">Audit &amp; Inspect</th>
            </tr>
          }
          emptyState={
            <>
              <p className="text-sm font-medium text-slate-900 dark:text-[#F8FAFC]">
                {loadingWorkspaces ? 'Loading customer workspaces...' : 'No workspaces found'}
              </p>
              <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-1">
                {debouncedQuery || workspaceCategoryFilter !== 'all'
                  ? 'Try clearing your search or category filter.'
                  : 'Verified customer workspaces will appear here as users sign up.'}
              </p>
              {(debouncedQuery || workspaceCategoryFilter !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setWorkspaceCategoryFilter('all');
                  }}
                  className="mt-3 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                >
                  Clear Filter
                </button>
              )}
            </>
          }
          renderRow={(w) => {
            const storageMeta = getByosBadgeMeta(w.storageProvider, w.storageConnected);
            const isExpiredByDate =
              w.licenseExpiresAt ? w.licenseExpiresAt.getTime() < Date.now() : false;
            const effectiveStatus = w.suspended
              ? 'suspended'
              : w.licenseStatus === 'active' && isExpiredByDate
                ? 'expired'
                : w.licenseStatus || 'unactivated';
            const statusMeta = getPassStatusMeta({
              effectiveStatus,
              isPlanActive: effectiveStatus === 'active',
              suspended: w.suspended,
            });
            const dirRow = directoryByWorkspaceId.get(w.id);
            const flags = dirRow?.workspaceCategoryFlags;
            const categoryTokens: string[] = [];
            if (flags?.hasMonthlyPass) categoryTokens.push('30-Day');
            if (flags?.hasMultiYearPass) categoryTokens.push('Multi-Year');
            if (flags?.hasExtraSeats) categoryTokens.push('Extra Seats');
            if (flags?.hasFreeGiveaway) categoryTokens.push('Free Giveaway');
            return (
              <tr
                onClick={() => setSelectedWorkspace(w)}
                className="h-[66px] hover:bg-blue-50/40 cursor-pointer transition-colors"
              >
                <td className="py-2.5 px-4">
                  <p className="font-medium text-slate-900 truncate max-w-[220px]">
                    {w.ownerName}
                  </p>
                  <p className="text-xs text-slate-500 truncate max-w-[220px]">
                    {w.ownerEmail}
                  </p>
                </td>
                <td className="py-2.5 px-4">
                  <p className="font-medium text-slate-900 truncate max-w-[220px]">
                    {w.name}
                  </p>
                  <p className="text-xs text-slate-500 truncate max-w-[260px]">
                    {w.industry} · {w.currency}
                    {categoryTokens.length > 0 ? ` · ${categoryTokens.join(' · ')}` : ''}
                  </p>
                </td>
                <td className="py-2.5 px-4">
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded border ${storageMeta.badgeClass}`}
                  >
                    {storageMeta.isConnected ? (
                      <HardDrive className="w-3 h-3 shrink-0" />
                    ) : (
                      <CloudOff className="w-3 h-3 shrink-0" />
                    )}
                    <span>{storageMeta.label}</span>
                  </span>
                </td>
                <td className="py-2.5 px-4">
                  <span
                    className={`inline-flex items-center text-[11px] font-semibold px-2 py-0.5 rounded border ${statusMeta.badgeClass}`}
                  >
                    {statusMeta.label}
                  </span>
                </td>
                <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-500">
                  {formatExactTimestamp(w.updatedAt)}
                </td>
                <td className="py-2.5 px-4 text-right">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg">
                    <span>Inspect</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </span>
                </td>
              </tr>
            );
          }}
        />
      </div>
    </div>
  );

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-[#F8FAFC] dark:bg-[#090D16] flex text-slate-900 dark:text-[#F8FAFC]">
      {/* Desktop Left Navigation Rail */}
      <aside className="hidden lg:block shrink-0 h-screen sticky top-0 self-start">
        {renderSidebarRail(false)}
      </aside>

      {/* Responsive Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Master Console Navigation"
          className="fixed inset-0 z-50 lg:hidden flex"
        >
          <div
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 h-full">{renderSidebarRail(true)}</div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 bg-white/95 dark:bg-[#0F1623]/95 backdrop-blur-xs border-b border-slate-200 dark:border-[#1E293B] px-4 sm:px-6 min-h-16 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-2 text-slate-600 dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-slate-100 dark:hover:bg-[#161F30] rounded-lg cursor-pointer"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[11px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>2FA Session</span>
                </span>
                <span>/</span>
                <span className="truncate">{tabHeaderMeta[activeTab].title}</span>
              </div>
              <h1 className="text-lg font-bold text-slate-900 dark:text-[#F8FAFC] font-display tracking-tight truncate">
                {tabHeaderMeta[activeTab].title}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 flex-1 sm:flex-initial justify-end min-w-[200px]">
            <div className="relative flex-1 sm:flex-initial sm:w-72">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  activeTab === 'users'
                    ? 'Search user email, name, UID...'
                    : activeTab === 'feedback'
                      ? 'Search bug reporter, module...'
                      : activeTab === 'activity'
                        ? 'Search actor, action, target...'
                        : 'Search workspace, owner, email...'
                }
                className="w-full h-9 pl-8 pr-3 text-xs text-slate-900 dark:text-[#F8FAFC] placeholder:text-slate-400 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
              />
            </div>
            <button
              type="button"
              onClick={() => void refreshAllConsoleData()}
              disabled={loadingUsers || loadingWorkspaces || loadingEvents || loadingFeedback}
              title="Refresh directory, workspaces, and alerts"
              className="h-9 px-3 text-xs font-semibold text-slate-700 dark:text-[#F8FAFC] bg-white dark:bg-[#0F1623] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-blue-600 dark:text-[#3B82F6] ${
                  loadingUsers || loadingWorkspaces || loadingEvents || loadingFeedback
                    ? 'animate-spin'
                    : ''
                }`}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </header>

        <main className="flex-1 min-w-0 w-full max-w-none p-4 sm:p-6 space-y-5">
          {actionFeedback && (
            <div
              data-testid="master-action-feedback"
              className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
                actionFeedback.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                  : 'bg-red-50 border-red-200 text-red-950'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {actionFeedback.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-red-700 shrink-0" />
                )}
                <span className="font-medium">{actionFeedback.message}</span>
              </div>
              <button
                type="button"
                onClick={() => setActionFeedback(null)}
                className="text-xs font-semibold underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Contextual Secondary Filter Strip for Users or Audit Logs */}
          {(activeTab === 'users' || activeTab === 'activity') && (
            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
              {activeTab === 'users' && (
                <>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-xs font-medium text-slate-500">Filter Directory:</span>
                    <select
                      aria-label="Filter users by plan"
                      value={userPlanFilter}
                      onChange={(e) => setUserPlanFilter(e.target.value)}
                      className="h-8.5 px-2.5 text-xs bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                    >
                      <option value="all">All Plans</option>
                      <option value="starter">Starter Pass</option>
                      <option value="team">Small Team Pass</option>
                      <option value="growth">Growing Company Pass</option>
                      <option value="enterprise">Enterprise Pass</option>
                      <option value="custom">30-Day Pass</option>
                      <option value="unactivated">Unactivated</option>
                    </select>
                    <select
                      aria-label="Filter users by status or expiry"
                      value={userStatusFilter}
                      onChange={(e) => setUserStatusFilter(e.target.value as UserStatusFilter)}
                      className="h-8.5 px-2.5 text-xs bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                    >
                      <option value="all">All Statuses</option>
                      <option value="active">Active Pass</option>
                      <option value="expiring_7d">Expiring &le; 7d</option>
                      <option value="expiring_30d">Expiring &le; 30d</option>
                      <option value="expired">Unactivated / Expired</option>
                      <option value="suspended">Suspended / Revoked</option>
                      <option value="refunded">Refunded</option>
                      <option value="auth_disabled">Auth Disabled</option>
                    </select>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-500">
                    Showing {filteredDirectoryUsers.length} of {usersDirectory.length} accounts
                  </span>
                </>
              )}

              {activeTab === 'activity' && (
                <div className="flex flex-wrap items-center justify-between gap-3 w-full">
                  <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
                    {(
                      [
                        { id: 'all', label: 'All Events' },
                        { id: 'auth', label: 'Accounts & Auth' },
                        { id: 'exports', label: 'Exports & Backups' },
                        { id: 'imports', label: 'Imports & Merges' },
                        { id: 'deletions', label: 'Deletions' },
                      ] as { id: ActivityCategory; label: string }[]
                    ).map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setCategoryFilter(cat.id)}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          categoryFilter === cat.id
                            ? 'bg-blue-600 text-white shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-500">
                    {filteredEvents.length} events
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Active View Content */}
          {activeTab === 'overview' ? (
            <div className="space-y-5">
              {/* Top Hero Analytics Row (2-Column Split: Bar Chart Left + 2x2 KPIs Right) */}
              <MasterRevenueSection
                revenue={revenueAnalytics}
                loading={loadingUsers}
                activePaidWorkspaces={usersSummary?.activePaidWorkspaces ?? 0}
                totalSeatsAllocated={usersSummary?.totalSeatsAllocated ?? 0}
                verifiedTotal={kpis.verifiedTotal}
                verified7d={kpis.verified7d}
                byosConnectedTotal={kpis.byosConnectedTotal}
                totalUsers={usersSummary?.totalUsers ?? usersDirectory.length}
              />

              {/* Subscribers by Pack Strip */}
              <section
                data-testid="subscribers-by-pack-card"
                className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                    Subscribers by Pack
                  </h2>
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">
                    Active &amp; queued customer workspaces
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                  {packBreakdownItems.map((card) => (
                    <div
                      key={card.id}
                      data-testid={`pack-count-${card.id}`}
                      className="px-3.5 py-2.5 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B]/80 rounded-lg"
                    >
                      <p className="text-[11px] font-medium text-slate-500 truncate">{card.label}</p>
                      <p className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${card.tone}`}>
                        {loadingUsers && !usersSummary ? '—' : card.value}
                      </p>
                    </div>
                  ))}
                </div>
              </section>

              {/* Searchable & Filterable Workspaces Table */}
              {renderWorkspacesTableSection()}
            </div>
          ) : activeTab === 'users' ? (
          <div className="space-y-4">
            {usersError && (
              <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center justify-between gap-3">
                <span>{usersError}</span>
                <button
                  type="button"
                  onClick={() => void loadUsersDirectory()}
                  className="px-3 py-1 font-medium bg-white border border-red-200 rounded-md hover:bg-red-100 cursor-pointer shrink-0"
                >
                  Retry
                </button>
              </div>
            )}

            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B]/90 rounded-xl overflow-hidden shadow-xs">
              <VirtualizedTable
                items={filteredDirectoryUsers}
                getRowKey={(u) => u.uid}
                estimateSize={72}
                colSpan={6}
                resetScrollKey={`${userPlanFilter}:${userStatusFilter}:${debouncedQuery}`}
                dataTestId="master-users-table"
                header={
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wide font-semibold text-slate-500">
                    <th className="py-3 px-4">User &amp; Verification</th>
                    <th className="py-3 px-4">Workspace &amp; BYOS Storage</th>
                    <th className="py-3 px-4">Plan &amp; Status</th>
                    <th className="py-3 px-4">Expiry &amp; Seats</th>
                    <th className="py-3 px-4">Created</th>
                    <th className="py-3 px-4 text-right">Pass Grants &amp; Actions</th>
                  </tr>
                }
                emptyState={
                  <>
                    <Users className="w-6 h-6 text-slate-400 mx-auto mb-2" />
                    <p className="text-sm font-medium text-slate-900">
                      {loadingUsers ? 'Loading All Users & Plans directory...' : 'No matching user accounts'}
                    </p>
                    <p className="text-xs text-slate-500 mt-1">
                      Firebase Auth users and Firestore workspaces are merged here for full lifecycle management.
                    </p>
                  </>
                }
                renderRow={(u) => {
                  const statusMeta = getPassStatusMeta({
                    effectiveStatus: u.effectiveStatus,
                    isPlanActive: u.isPlanActive,
                    authDisabled: u.authDisabled,
                    suspended: u.suspended,
                  });
                  const storageMeta = getByosBadgeMeta(u.storageProvider, u.storageConnected);
                  return (
                    <tr className="h-[72px] hover:bg-slate-50/90">
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-medium text-slate-900 truncate max-w-[165px]">
                            {u.displayName || 'Unnamed User'}
                          </span>
                          <span
                            className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border shrink-0 ${
                              u.emailVerified
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : 'bg-slate-100 text-slate-600 border-slate-200'
                            }`}
                          >
                            {u.emailVerified ? 'Verified' : 'Unverified'}
                          </span>
                          {u.membershipRole === 'company_staff' && (
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                              Staff
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 truncate max-w-[230px] mt-0.5">
                          {u.email || u.uid}
                        </p>
                      </td>

                      <td className="py-2.5 px-4">
                        <p className="text-xs font-medium text-slate-900 truncate max-w-[180px]">
                          {u.hasWorkspace ? u.workspaceName : 'No workspace created'}
                        </p>
                        <div className="mt-1 flex items-center gap-1.5">
                          <span
                            className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border ${storageMeta.badgeClass}`}
                          >
                            {storageMeta.isConnected ? (
                              <Cloud className="w-3 h-3 shrink-0" />
                            ) : (
                              <CloudOff className="w-3 h-3 shrink-0" />
                            )}
                            <span>{storageMeta.label}</span>
                          </span>
                        </div>
                      </td>

                      <td className="py-2.5 px-4 text-xs">
                        <p className="font-medium text-slate-900">{u.planName}</p>
                        <span
                          className={`mt-1 inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded border ${statusMeta.badgeClass}`}
                        >
                          {statusMeta.label}
                        </span>
                      </td>

                      <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-600">
                        <p>
                          {u.licenseExpiresAt
                            ? `${formatShortDate(u.licenseExpiresAt)}${
                                u.daysRemaining !== null
                                  ? u.daysRemaining >= 0
                                    ? ` (${u.daysRemaining}d)`
                                    : ' (expired)'
                                  : ''
                              }`
                            : u.isPlanActive
                              ? 'Lifetime'
                              : '—'}
                        </p>
                        <p className="text-[11px] text-slate-400">
                          {u.activeStaffCount}/{u.totalAllowedStaff} staff
                          {u.extraSeats > 0 ? ` (+${u.extraSeats})` : ''}
                        </p>
                      </td>

                      <td className="py-2.5 px-4 text-xs font-mono tabular-nums text-slate-600">
                        <p>{u.createdAt ? formatShortDate(u.createdAt) : '—'}</p>
                        <p className="text-[11px] text-slate-400">
                          {u.lastActiveAt ? `Active ${formatShortDate(u.lastActiveAt)}` : 'No activity'}
                        </p>
                      </td>

                      <td className="py-2.5 px-4 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            title="Grant 30-Day Pass (+30 Days)"
                            onClick={() =>
                              openPlanConfirmation({
                                user: u,
                                action: 'grant_plan',
                                label: '30-Day Pass (+30 Days)',
                                payload: {
                                  action: 'grant_plan',
                                  tier: 'custom',
                                  baseSeats: 5,
                                  extraSeats: 0,
                                  durationDays: 30,
                                },
                              })
                            }
                            className="px-2.5 py-1.5 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            +30d Pass
                          </button>
                          <button
                            type="button"
                            data-testid={`manage-user-${u.uid}`}
                            onClick={() => openManagingUser(u)}
                            className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            Manage Plan
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                }}
              />
            </div>
          </div>
        ) : activeTab === 'accounts' ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-4">
              <div className="sm:border-r border-slate-100 sm:pr-3">
                <p className="text-[11px] font-medium text-slate-500">Not Connected</p>
                <p className="text-lg font-mono tabular-nums font-bold text-slate-700 mt-0.5">
                  {kpis.storageBreakdown.notConnected}
                </p>
              </div>
              <div className="sm:border-r border-slate-100 sm:pr-3">
                <p className="text-[11px] font-medium text-slate-500">Google Drive BYOS</p>
                <p className="text-lg font-mono tabular-nums font-bold text-blue-700 mt-0.5">
                  {kpis.storageBreakdown.googleDrive}
                </p>
              </div>
              <div className="sm:border-r border-slate-100 sm:pr-3">
                <p className="text-[11px] font-medium text-slate-500">OneDrive (Legacy)</p>
                <p className="text-lg font-mono tabular-nums font-bold text-amber-700 mt-0.5">
                  {kpis.storageBreakdown.oneDrive}
                </p>
              </div>
              <div className="sm:border-r border-slate-100 sm:pr-3">
                <p className="text-[11px] font-medium text-slate-500">Dropbox AppFolder</p>
                <p className="text-lg font-mono tabular-nums font-bold text-indigo-700 mt-0.5">
                  {kpis.storageBreakdown.dropbox}
                </p>
              </div>
              <div>
                <p className="text-[11px] font-medium text-slate-500">Local Synced Folder</p>
                <p className="text-lg font-mono tabular-nums font-bold text-emerald-700 mt-0.5">
                  {kpis.storageBreakdown.localFolder}
                </p>
              </div>
            </div>
            {renderWorkspacesTableSection()}
          </div>
        ) : activeTab === 'licenses' ? (
          <div className="space-y-4">
            <form
              onSubmit={handleCreateLicense}
              className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 grid grid-cols-1 md:grid-cols-5 gap-3 items-end"
            >
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Company Name
                </label>
                <input
                  type="text"
                  required
                  value={newLicenseCompany}
                  onChange={(e) => setNewLicenseCompany(e.target.value)}
                  placeholder="Acme Logistics"
                  className="w-full h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Owner Email
                </label>
                <input
                  type="email"
                  required
                  value={newLicenseEmail}
                  onChange={(e) => setNewLicenseEmail(e.target.value)}
                  placeholder="owner@acme.com"
                  className="w-full h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Plan Tier
                </label>
                <select
                  value={newLicensePlan}
                  onChange={(e) => {
                    const nextPlan = e.target.value as
                      | 'starter'
                      | 'team'
                      | 'growth'
                      | 'enterprise'
                      | 'custom'
                      | 'free'
                      | 'pro';
                    setNewLicensePlan(nextPlan);
                    const defaultSeatsMap: Record<string, number> = {
                      starter: 3,
                      team: 10,
                      growth: 30,
                      enterprise: 100,
                      custom: 5,
                      pro: 10,
                      free: 3,
                    };
                    if (defaultSeatsMap[nextPlan]) {
                      setNewLicenseSeats(defaultSeatsMap[nextPlan]);
                    }
                  }}
                  className="w-full h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                >
                  <option value="starter">Starter (3 seats)</option>
                  <option value="team">Small Team (10 seats)</option>
                  <option value="growth">Growing Company (30 seats)</option>
                  <option value="enterprise">Enterprise (100 seats)</option>
                  <option value="custom">30-Day Pass (5 seats)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Seat Limit
                </label>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  value={newLicenseSeats}
                  onChange={(e) => setNewLicenseSeats(Number(e.target.value) || 1)}
                  className="w-full h-9 px-3 text-sm font-mono tabular-nums bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                />
              </div>
              <button
                type="submit"
                className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Issue License
              </button>
            </form>

            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
              {licenses.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  No company licenses issued yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[680px] text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <tr>
                        <th className="py-2.5 px-4">Company</th>
                        <th className="py-2.5 px-4">License Key</th>
                        <th className="py-2.5 px-4">Owner Email</th>
                        <th className="py-2.5 px-4">Plan &amp; Seats</th>
                        <th className="py-2.5 px-4">Status</th>
                        <th className="py-2.5 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {licenses.map((lic) => (
                        <tr key={lic.id} className="hover:bg-slate-50">
                          <td className="py-2.5 px-4 font-medium text-slate-900">
                            {lic.companyName}
                          </td>
                          <td className="py-2.5 px-4 font-mono text-slate-700">
                            {lic.licenseKey || lic.companyId}
                          </td>
                          <td className="py-2.5 px-4 text-slate-600">{lic.ownerEmail}</td>
                          <td className="py-2.5 px-4 font-mono tabular-nums text-slate-700">
                            {lic.plan} · {lic.seatsLimit} seats
                          </td>
                          <td className="py-2.5 px-4">
                            <span
                              className={
                                lic.status === 'active'
                                  ? 'text-emerald-700 font-medium'
                                  : 'text-red-700 font-medium'
                              }
                            >
                              {lic.status === 'active' ? 'Active' : 'Suspended'}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => void handleToggleLicenseStatus(lic)}
                              className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                            >
                              {lic.status === 'active' ? 'Suspend' : 'Reactivate'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : activeTab === 'announcements' ? (
          <div className="space-y-4">
            <form
              onSubmit={handleCreateAnnouncement}
              className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-3"
            >
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <input
                  type="text"
                  required
                  value={newAnnouncementTitle}
                  onChange={(e) => setNewAnnouncementTitle(e.target.value)}
                  placeholder="Announcement title"
                  className="h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600 md:col-span-2"
                />
                <select
                  value={newAnnouncementSeverity}
                  onChange={(e) =>
                    setNewAnnouncementSeverity(e.target.value as 'info' | 'warning')
                  }
                  className="h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                >
                  <option value="info">Operational Info</option>
                  <option value="warning">Maintenance Warning</option>
                </select>
              </div>
              <div className="flex flex-col sm:flex-row gap-3">
                <input
                  type="text"
                  required
                  value={newAnnouncementMessage}
                  onChange={(e) => setNewAnnouncementMessage(e.target.value)}
                  placeholder="Broadcast message stored in system_announcements..."
                  className="flex-1 h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                />
                <button
                  type="submit"
                  className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer whitespace-nowrap shrink-0"
                >
                  Publish Notice
                </button>
              </div>
            </form>

            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B]/90 rounded-xl divide-y divide-slate-100 shadow-xs">
              {announcements.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  <Megaphone className="w-5 h-5 text-slate-400 mx-auto mb-2" />
                  <p className="font-medium text-slate-900">No platform announcements published.</p>
                  <p className="mt-0.5 text-slate-500">
                    Active notices appear automatically as a top workspace banner for CRM customers.
                  </p>
                </div>
              ) : (
                announcements.map((ann) => (
                  <div key={ann.id} className="p-4 flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold text-slate-900">{ann.title}</p>
                        <span
                          className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded border ${
                            ann.severity === 'warning'
                              ? 'bg-amber-50 text-amber-800 border-amber-200'
                              : 'bg-blue-50 text-blue-800 border-blue-200'
                          }`}
                        >
                          {ann.severity}
                        </span>
                        <span
                          className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded border ${
                            ann.active
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-slate-100 text-slate-600 border-slate-200'
                          }`}
                        >
                          {ann.active ? 'Active' : 'Paused'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 mt-1">{ann.message}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-mono tabular-nums text-slate-400 mr-1">
                        {ann.createdAt.toLocaleDateString()}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleToggleAnnouncementActive(ann)}
                        className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                      >
                        {ann.active ? 'Deactivate' : 'Activate'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteAnnouncement(ann)}
                        className="px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : activeTab === 'activity' ? (
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
            <VirtualizedTable
              items={filteredEvents}
              getRowKey={(ev) => `${ev.ownerId}_${ev.id}`}
              estimateSize={60}
              colSpan={4}
              resetScrollKey={`${categoryFilter}:${debouncedQuery}`}
              dataTestId="admin-activity-table"
              header={
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-4">Event</th>
                  <th className="py-2.5 px-4">Actor</th>
                  <th className="py-2.5 px-4">Target &amp; Details</th>
                  <th className="py-2.5 px-4 text-right">Timestamp</th>
                </tr>
              }
              emptyState={
                <>
                  <p className="text-sm font-medium text-slate-900">
                    {loadingEvents ? 'Loading live activity feed...' : 'No events match filter'}
                  </p>
                  <p className="text-xs text-slate-500 mt-1">
                    Signups, logins, workspace creations, exports, and deletions stream here automatically.
                  </p>
                </>
              }
              renderRow={(ev) => {
                const display = getActionDisplay(ev.action);
                const metaSummary = ev.metadata
                  ? Object.entries(ev.metadata)
                      .filter(([, v]) => v !== undefined && v !== '')
                      .slice(0, 3)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(' · ')
                  : '';
                return (
                  <tr className="h-[60px] hover:bg-slate-50">
                    <td className="py-2.5 px-4 text-xs">
                      <span className={display.toneClass}>{display.label}</span>
                      <span className="block text-[11px] font-mono text-slate-400">
                        {ev.entityType}
                      </span>
                    </td>
                    <td className="py-2.5 px-4">
                      <p className="text-sm font-medium text-slate-900 truncate max-w-[220px]">
                        {ev.actorName}
                      </p>
                      <p className="text-xs text-slate-500 truncate max-w-[220px]">
                        {ev.actorEmail}
                      </p>
                    </td>
                    <td className="py-2.5 px-4">
                      <p className="text-sm text-slate-900 truncate max-w-[340px]">
                        {ev.entityName}
                      </p>
                      {metaSummary && (
                        <p className="text-xs font-mono text-slate-500 truncate max-w-[340px]">
                          {metaSummary}
                        </p>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {ev.createdAt.toLocaleString()}
                    </td>
                  </tr>
                );
              }}
            />
          </div>
        ) : activeTab === 'team' ? (
          <div className="space-y-4" data-testid="admin-team-panel">
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-950">
              Master Admin subdomain access and <code className="font-mono">/api/master/*</code> endpoints are strictly locked to verified <code className="font-mono">admin === true</code> claims with 2FA verification. Legacy Admin Staff records remain read-only below.
            </div>

            {isMasterAdmin && (
              <>
                <form
                  onSubmit={handleCreateAdminInvite}
                  className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-3"
                >
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      Admin Staff Invitations (Inactive on Master Subdomain)
                    </h2>
                    <p className="text-xs text-slate-500">
                      Manage historical platform admin invites stored in <code className="font-mono">platform_admin_invites</code>.
                    </p>
                  </div>

                  {adminInviteError && (
                    <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                      {adminInviteError}
                    </div>
                  )}
                  {adminInviteNotice && (
                    <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                      {adminInviteNotice}
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row gap-3">
                    <input
                      type="email"
                      required
                      value={newAdminInviteEmail}
                      onChange={(e) => setNewAdminInviteEmail(e.target.value)}
                      placeholder="teammate@company.com"
                      className="flex-1 h-9 px-3 text-sm bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                    />
                    <button
                      type="submit"
                      disabled={adminInviteBusy}
                      className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>{adminInviteBusy ? 'Creating...' : 'Create Single-Use Invite'}</span>
                    </button>
                  </div>
                </form>

                <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
                    <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
                      Admin Staff Invitations ({platformAdminInvites.length})
                    </h3>
                  </div>
                  {platformAdminInvites.length === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-500">
                      No Admin Staff invitations generated yet.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] text-left border-collapse text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                          <tr>
                            <th className="py-2.5 px-4">Invite Code</th>
                            <th className="py-2.5 px-4">Invited Email</th>
                            <th className="py-2.5 px-4">Status</th>
                            <th className="py-2.5 px-4">Expires</th>
                            <th className="py-2.5 px-4 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {platformAdminInvites.map((inv) => (
                            <tr key={inv.id} className="hover:bg-slate-50">
                              <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">
                                {inv.code}
                              </td>
                              <td className="py-2.5 px-4 text-slate-700">{inv.email}</td>
                              <td className="py-2.5 px-4">
                                <span
                                  className={
                                    inv.status === 'accepted'
                                      ? 'text-emerald-700 font-medium'
                                      : inv.status === 'revoked'
                                        ? 'text-red-700 font-medium'
                                        : 'text-amber-700 font-medium'
                                  }
                                >
                                  {inv.status}
                                </span>
                              </td>
                              <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                                {inv.expiresAt.toLocaleDateString()}
                              </td>
                              <td className="py-2.5 px-4 text-right space-x-2 whitespace-nowrap">
                                {inv.status === 'pending' && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => void handleCopyPlatformInviteLink(inv.code)}
                                      className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      {copiedInviteCode === inv.code ? (
                                        <>
                                          <Check className="w-3 h-3 text-emerald-700" />
                                          <span>Copied</span>
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="w-3 h-3" />
                                          <span>Copy Link</span>
                                        </>
                                      )}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleRevokeAdminInvite(inv)}
                                      className="px-2.5 py-1 text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 rounded-md cursor-pointer"
                                    >
                                      Revoke
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteAdminInvite(inv)}
                                  className="px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-md inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  <span>Delete</span>
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
                <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
                  Active &amp; Suspended Admin Staff ({platformAdmins.length})
                </h3>
              </div>
              {platformAdmins.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  No Admin Staff members have joined yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] text-left border-collapse text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <tr>
                        <th className="py-2.5 px-4">Operator</th>
                        <th className="py-2.5 px-4">Role</th>
                        <th className="py-2.5 px-4">Status</th>
                        <th className="py-2.5 px-4">Joined</th>
                        <th className="py-2.5 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {platformAdmins.map((member) => (
                        <tr key={member.id} className="hover:bg-slate-50">
                          <td className="py-2.5 px-4">
                            <p className="font-medium text-slate-900">{member.displayName}</p>
                            <p className="text-slate-500">{member.email}</p>
                          </td>
                          <td className="py-2.5 px-4 font-mono text-slate-700">
                            {member.role}
                          </td>
                          <td className="py-2.5 px-4">
                            <span
                              className={
                                member.status === 'active'
                                  ? 'text-emerald-700 font-medium'
                                  : 'text-red-700 font-medium'
                              }
                            >
                              {member.status === 'active' ? 'Active' : 'Suspended'}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                            {member.createdAt.toLocaleDateString()}
                          </td>
                          <td className="py-2.5 px-4 text-right space-x-2 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => void handleToggleAdminStaffStatus(member)}
                              className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                            >
                              {member.status === 'active' ? 'Suspend' : 'Reactivate'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteAdminStaffMember(member)}
                              className="px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-md inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Remove</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        ) : activeTab === 'ai' ? (
          <MasterAiOperationsTab
            authUser={authUser}
            usersDirectory={usersDirectory}
            searchQuery={debouncedQuery}
            onActionSuccess={(message) => setActionFeedback({ type: 'success', message })}
            onActionError={(message) => setActionFeedback({ type: 'error', message })}
          />
        ) : activeTab === 'feedback' ? (
          <MasterFeedbackTab
            authUser={authUser}
            reports={feedbackReports}
            unreadCount={unreadFeedbackCount}
            loading={loadingFeedback}
            searchQuery={debouncedQuery}
            onRefresh={loadFeedbackReports}
            onActionSuccess={async (message, giftedPass) => {
              setActionFeedback({ type: 'success', message });
              await loadFeedbackReports();
              if (giftedPass) {
                await loadUsersDirectory();
              }
            }}
            onActionError={(message) => {
              setActionFeedback({ type: 'error', message });
            }}
          />
        ) : activeTab === 'integrations' ? (
          <MasterTallyConfigTab
            authUser={authUser}
            onActionSuccess={(message) => setActionFeedback({ type: 'success', message })}
            onActionError={(message) => setActionFeedback({ type: 'error', message })}
          />
        ) : (
          <div className="space-y-4" data-testid="admin-performance-panel">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5">
                <p className="text-xs font-medium text-slate-500">JS Heap Used</p>
                <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                  {perfMemory.usedHeapMB !== null ? `${perfMemory.usedHeapMB} MB` : 'n/a'}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {perfMemory.heapLimitMB !== null
                    ? `Limit: ${perfMemory.heapLimitMB} MB`
                    : 'Chromium memory API only'}
                </p>
              </div>
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5">
                <p className="text-xs font-medium text-slate-500">Code-Split JS Chunks</p>
                <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                  {perfChunks.loadedJsChunks}
                </p>
                <p className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                  {perfChunks.loadedJsKB} KB loaded lazily
                </p>
              </div>
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5">
                <p className="text-xs font-medium text-slate-500">Peak Virtual DOM Savings</p>
                <p className="mt-2 text-2xl font-bold text-emerald-700 font-mono tabular-nums">
                  {(() => {
                    const pcts = perfEntries
                      .map((e) => e.domReductionPct)
                      .filter((v): v is number => typeof v === 'number');
                    return pcts.length > 0 ? `${Math.max(...pcts)}%` : '—';
                  })()}
                </p>
                <p className="mt-1 text-xs text-slate-500">Rows skipped from DOM tree</p>
              </div>
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 flex flex-col justify-between">
                <div>
                  <p className="text-xs font-medium text-slate-500">Session Snapshots</p>
                  <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                    {perfEntries.length}
                  </p>
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={refreshPerfMetrics}
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                  >
                    Refresh
                  </button>
                  <button
                    type="button"
                    onClick={clearPerformanceSnapshots}
                    className="px-2.5 py-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-md cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              </div>
            </div>

            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
                <h2 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
                  Component Mount &amp; Virtualization Footprint
                </h2>
                <span className="text-xs text-slate-500 font-mono">
                  window.__VEYLO_PERF__
                </span>
              </div>
              {perfEntries.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  Navigate CRM views to record component mount times, heap deltas, and virtualized row counts.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-[460px]">
                  <table className="w-full min-w-[680px] text-left border-collapse text-xs">
                    <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500 font-medium">
                      <tr>
                        <th className="py-2.5 px-4">Component</th>
                        <th className="py-2.5 px-4">Mount (ms)</th>
                        <th className="py-2.5 px-4">Renders</th>
                        <th className="py-2.5 px-4">Heap (MB)</th>
                        <th className="py-2.5 px-4">Virtual Rows</th>
                        <th className="py-2.5 px-4">DOM Saved</th>
                        <th className="py-2.5 px-4 text-right">Chunks</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {[...perfEntries].reverse().map((entry) => (
                        <tr key={entry.id} className="hover:bg-slate-50">
                          <td className="py-2.5 px-4 font-sans font-medium text-slate-900">
                            {entry.componentName}
                          </td>
                          <td className="py-2.5 px-4 text-slate-700">{entry.mountMs}</td>
                          <td className="py-2.5 px-4 text-slate-600">{entry.renderCount}</td>
                          <td className="py-2.5 px-4 text-slate-700">
                            {entry.usedHeapMB !== null ? entry.usedHeapMB : 'n/a'}
                            {entry.heapDeltaMB !== null && (
                              <span className="text-slate-400 ml-1">
                                ({entry.heapDeltaMB >= 0 ? `+${entry.heapDeltaMB}` : entry.heapDeltaMB})
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-slate-700">
                            {entry.totalItems !== undefined
                              ? `${entry.renderedItems ?? 0} / ${entry.totalItems}`
                              : '—'}
                          </td>
                          <td className="py-2.5 px-4 text-emerald-700 font-semibold">
                            {entry.domReductionPct !== undefined
                              ? `${entry.domReductionPct}%`
                              : '—'}
                          </td>
                          <td className="py-2.5 px-4 text-right text-slate-600">
                            {entry.loadedJsChunks} ({entry.loadedJsKB} KB)
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

          <p className="text-xs text-slate-500">
            Master Admin operations execute strictly on the isolated Master Admin host with TOTP 2FA session validation, atomic Firestore plan updates, and immutable <code className="font-mono">master_audit_logs</code>.
          </p>
        </main>
      </div>

      {/* Manage User & Plan Lifecycle Slide-Over Drawer */}
      {managingUser && (
        <div className="fixed inset-0 z-50 flex justify-end overflow-hidden">
          <div
            className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs"
            onClick={() => setManagingUser(null)}
            aria-hidden="true"
          />
          <div
            data-testid="manage-user-drawer"
            className="relative z-10 w-full max-w-full sm:max-w-xl bg-white h-full border-l border-slate-200 shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 font-display truncate">
                  {managingUser.displayName || 'User Account'}
                </h2>
                <p className="text-xs text-slate-500 truncate mt-0.5">
                  {managingUser.email} · UID: <span className="font-mono">{managingUser.uid}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManagingUser(null)}
                aria-label="Close user plan drawer"
                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-6">
              {/* Current Snapshot */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                  <span className="text-[11px] text-slate-500 block">Plan &amp; Status</span>
                  <span className="text-xs font-semibold text-slate-900 block mt-0.5">
                    {managingUser.planName}
                  </span>
                  <span className="text-[11px] font-mono text-slate-600 uppercase">
                    {managingUser.effectiveStatus}
                  </span>
                </div>
                <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                  <span className="text-[11px] text-slate-500 block">Expiry / Remaining</span>
                  <span className="text-xs font-mono font-semibold text-slate-900 block mt-0.5">
                    {managingUser.licenseExpiresAt
                      ? formatShortDate(managingUser.licenseExpiresAt)
                      : managingUser.isPlanActive
                        ? 'Lifetime'
                        : '—'}
                  </span>
                  <span className="text-[11px] font-mono text-slate-600">
                    {managingUser.daysRemaining !== null ? `${managingUser.daysRemaining}d left` : ''}
                  </span>
                </div>
                <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                  <span className="text-[11px] text-slate-500 block">BYOS Cloud Storage</span>
                  <span className="text-xs font-semibold text-slate-900 block mt-0.5">
                    {getByosBadgeMeta(managingUser.storageProvider, managingUser.storageConnected).label}
                  </span>
                  <span className="text-[11px] text-slate-600 font-mono">
                    {managingUser.activeStaffCount}/{managingUser.totalAllowedStaff} seats
                  </span>
                </div>
              </div>

              {/* Reason Input shared across plan actions */}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Admin Audit Note / Reason (Optional)
                </label>
                <input
                  type="text"
                  value={planActionReason}
                  onChange={(e) => setPlanActionReason(e.target.value)}
                  placeholder="e.g. Manual bank wire renewal, VIP 30-day courtesy pass..."
                  className="w-full h-9 px-3 text-xs bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                />
              </div>

              {/* 1-Click Executive Pass Presets (Recorded in Customer Payment & Pass History) */}
              <div
                data-testid="master-gift-pack-presets"
                className="border border-blue-200/80 bg-blue-50/40 rounded-xl p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide inline-flex items-center gap-1.5">
                    <Gift className="w-3.5 h-3.5 text-blue-700" />
                    <span>1-Click Gifted Pass Grants</span>
                  </h3>
                  <span className="text-[11px] text-slate-500">
                    Queues cleanly at tail · $0.00 Free Giveaway
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  <button
                    type="button"
                    data-testid="gift-pack-custom"
                    onClick={() =>
                      openPlanConfirmation({
                        user: managingUser,
                        action: 'grant_plan',
                        label: '30-Day Pass (+30 Days · 5 seats)',
                        payload: {
                          action: 'grant_plan',
                          tier: 'custom',
                          baseSeats: 5,
                          extraSeats: 0,
                          durationDays: 30,
                        },
                      })
                    }
                    className="p-2.5 text-left bg-white hover:bg-blue-50 border border-blue-200 rounded-lg cursor-pointer transition-colors"
                  >
                    <p className="text-xs font-semibold text-blue-900">30-Day Pass</p>
                    <p className="text-[11px] font-mono text-blue-700 mt-0.5">+30 Days · 5 seats</p>
                  </button>
                  <button
                    type="button"
                    data-testid="gift-pack-starter"
                    onClick={() =>
                      openPlanConfirmation({
                        user: managingUser,
                        action: 'grant_plan',
                        label: '1-Year Starter (+365 Days · 3 seats)',
                        payload: {
                          action: 'grant_plan',
                          tier: 'starter',
                          baseSeats: 3,
                          extraSeats: 0,
                          durationDays: 365,
                        },
                      })
                    }
                    className="p-2.5 text-left bg-white hover:bg-emerald-50 border border-slate-200 hover:border-emerald-200 rounded-lg cursor-pointer transition-colors"
                  >
                    <p className="text-xs font-semibold text-slate-900">1-Year Starter</p>
                    <p className="text-[11px] font-mono text-slate-600 mt-0.5">+365 Days · 3 seats</p>
                  </button>
                  <button
                    type="button"
                    data-testid="gift-pack-team"
                    onClick={() =>
                      openPlanConfirmation({
                        user: managingUser,
                        action: 'grant_plan',
                        label: '2-Year Small Team (+730 Days · 10 seats)',
                        payload: {
                          action: 'grant_plan',
                          tier: 'team',
                          baseSeats: 10,
                          extraSeats: 0,
                          durationDays: 730,
                        },
                      })
                    }
                    className="p-2.5 text-left bg-white hover:bg-emerald-50 border border-slate-200 hover:border-emerald-200 rounded-lg cursor-pointer transition-colors"
                  >
                    <p className="text-xs font-semibold text-slate-900">2-Year Small Team</p>
                    <p className="text-[11px] font-mono text-slate-600 mt-0.5">+730 Days · 10 seats</p>
                  </button>
                  <button
                    type="button"
                    data-testid="gift-pack-growth"
                    onClick={() =>
                      openPlanConfirmation({
                        user: managingUser,
                        action: 'grant_plan',
                        label: '2-Year Growing Company (+730 Days · 30 seats)',
                        payload: {
                          action: 'grant_plan',
                          tier: 'growth',
                          baseSeats: 30,
                          extraSeats: 0,
                          durationDays: 730,
                        },
                      })
                    }
                    className="p-2.5 text-left bg-white hover:bg-emerald-50 border border-slate-200 hover:border-emerald-200 rounded-lg cursor-pointer transition-colors"
                  >
                    <p className="text-xs font-semibold text-slate-900">2-Year Growing Company</p>
                    <p className="text-[11px] font-mono text-slate-600 mt-0.5">+730 Days · 30 seats</p>
                  </button>
                  <button
                    type="button"
                    data-testid="gift-pack-enterprise"
                    onClick={() =>
                      openPlanConfirmation({
                        user: managingUser,
                        action: 'grant_plan',
                        label: '2-Year Enterprise (+730 Days · 100 seats)',
                        payload: {
                          action: 'grant_plan',
                          tier: 'enterprise',
                          baseSeats: 100,
                          extraSeats: 0,
                          durationDays: 730,
                        },
                      })
                    }
                    className="p-2.5 text-left bg-white hover:bg-emerald-50 border border-slate-200 hover:border-emerald-200 rounded-lg cursor-pointer transition-colors"
                  >
                    <p className="text-xs font-semibold text-slate-900">2-Year Enterprise</p>
                    <p className="text-[11px] font-mono text-slate-600 mt-0.5">+730 Days · 100 seats</p>
                  </button>
                </div>
              </div>

              {/* Section 1: Quick Extend Days */}
              <div className="border border-slate-200 rounded-xl p-4 space-y-3">
                <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
                  1. Quick Add Days (Extend Expiry)
                </h3>
                <div className="flex flex-wrap gap-2">
                  {[30, 90, 365, 730].map((days) => (
                    <button
                      key={days}
                      type="button"
                      onClick={() =>
                        openPlanConfirmation({
                          user: managingUser,
                          action: 'add_days',
                          label: `Add +${days} Days`,
                          payload: { action: 'add_days', durationDays: days },
                        })
                      }
                      className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                    >
                      +{days} Days
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={customAddDays}
                    onChange={(e) => setCustomAddDays(Math.max(1, Number(e.target.value) || 1))}
                    className="w-28 h-9 px-3 text-xs font-mono tabular-nums bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      openPlanConfirmation({
                        user: managingUser,
                        action: 'add_days',
                        label: `Extend by +${customAddDays} Days`,
                        payload: { action: 'add_days', durationDays: customAddDays },
                      })
                    }
                    className="h-9 px-3.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
                  >
                    Add Custom Days
                  </button>
                </div>
              </div>

              {/* Section 2: Lifecycle Controls */}
              <div className="border border-slate-200 rounded-xl p-4 space-y-3">
                <h3 className="text-xs font-semibold text-slate-900 uppercase tracking-wide">
                  2. Plan &amp; Auth Lifecycle Controls
                </h3>
                <div className="flex flex-wrap gap-2.5">
                  {managingUser.effectiveStatus !== 'suspended' ? (
                    <button
                      type="button"
                      onClick={() =>
                        openPlanConfirmation({
                          user: managingUser,
                          action: 'revoke_plan',
                          label: 'Suspend / Revoke Plan',
                          payload: { action: 'revoke_plan' },
                        })
                      }
                      className="h-9 px-3.5 text-xs font-medium text-red-800 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg cursor-pointer"
                    >
                      Suspend / Revoke Plan
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        openPlanConfirmation({
                          user: managingUser,
                          action: 'reactivate_plan',
                          label: 'Reactivate Plan',
                          payload: { action: 'reactivate_plan' },
                        })
                      }
                      className="h-9 px-3.5 text-xs font-medium text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg cursor-pointer"
                    >
                      Reactivate Plan
                    </button>
                  )}

                  {managingUser.uid !== authUser?.uid ? (
                    managingUser.authDisabled ? (
                      <button
                        type="button"
                        onClick={() =>
                          openPlanConfirmation({
                            user: managingUser,
                            action: 'reactivate_auth',
                            label: 'Enable Firebase Auth Login',
                            payload: { action: 'reactivate_auth' },
                          })
                        }
                        className="h-9 px-3.5 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
                      >
                        Enable Login (Auth)
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          openPlanConfirmation({
                            user: managingUser,
                            action: 'suspend_auth',
                            label: 'Suspend Firebase Auth Login',
                            payload: { action: 'suspend_auth' },
                          })
                        }
                        className="h-9 px-3.5 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-lg cursor-pointer"
                      >
                        Suspend Login (Auth)
                      </button>
                    )
                  ) : (
                    <span className="h-9 px-3 inline-flex items-center text-xs text-slate-500 bg-slate-100 rounded-lg">
                      Current Master Admin (Self-Suspend Disabled)
                    </span>
                  )}

                  {managingUser.workspaceId && (
                    <button
                      type="button"
                      disabled={purgingWorkspaceId === managingUser.workspaceId}
                      onClick={() => void handlePurgeWorkspaceSeededData(managingUser.workspaceId!)}
                      className="h-9 px-3.5 text-xs font-medium text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 disabled:opacity-50 rounded-lg cursor-pointer"
                    >
                      {purgingWorkspaceId === managingUser.workspaceId
                        ? 'Purging...'
                        : 'Purge Mock / Seeded Data'}
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500 font-mono truncate">
                Workspace: {managingUser.workspaceId || 'Not Created Yet'}
              </span>
              <button
                type="button"
                onClick={() => setManagingUser(null)}
                className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Double-Confirm 2FA Modal for Plan Lifecycle Mutations */}
      {pendingPlanModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => !executingPlanAction && setPendingPlanModal(null)}
            aria-hidden="true"
          />
          <div
            ref={planModalRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Confirm Master Plan Action"
            data-testid="plan-action-2fa-modal"
            className="relative z-10 w-full max-w-md bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden outline-none"
          >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-700" />
                <h2 className="text-sm font-semibold text-slate-900 font-display">
                  Confirm Master Plan Action (2FA Required)
                </h2>
              </div>
              <button
                type="button"
                disabled={executingPlanAction}
                onClick={() => setPendingPlanModal(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-md cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleConfirmPlanAction(e, false)}
              className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4"
            >
              <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-950 space-y-1">
                <p className="font-semibold">
                  Are you sure you want to execute &ldquo;{pendingPlanModal.label}&rdquo; for{' '}
                  {pendingPlanModal.user.email || pendingPlanModal.user.uid}?
                </p>
                <p className="text-amber-900 font-mono text-[11px]">
                  Target ID: {pendingPlanModal.targetWorkspaceId}
                </p>
              </div>

              {modalActionError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
                  {modalActionError}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Fresh 6-Digit Authenticator Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  data-testid="plan-action-2fa-code"
                  value={modalTotpCode}
                  onChange={(e) => setModalTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                  className="w-full h-11 px-3 text-base tracking-[0.35em] text-center font-mono tabular-nums bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600"
                />
              </div>

              {twoFactorSetupInfo && !twoFactorSetupInfo.configured && (
                <div className="space-y-2 border-t border-slate-200 pt-3">
                  {twoFactorSetupInfo.hasSessionSecret ? (
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        Or Master Session Secret Fallback
                      </label>
                      <input
                        type="password"
                        value={modalFallbackSecret}
                        onChange={(e) => setModalFallbackSecret(e.target.value)}
                        placeholder="Enter MASTER_SESSION_SECRET"
                        className="w-full h-9 px-3 text-xs bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={executingPlanAction}
                      onClick={() => void handleConfirmPlanAction(undefined, true)}
                      className="w-full h-9 px-3 text-xs font-medium text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg cursor-pointer"
                    >
                      Confirm with Preview Fallback (No TOTP Secret Configured)
                    </button>
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  disabled={executingPlanAction}
                  onClick={() => setPendingPlanModal(null)}
                  className="h-9 px-4 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="confirm-plan-action-btn"
                  disabled={executingPlanAction}
                  className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer"
                >
                  {executingPlanAction ? 'Applying...' : 'Confirm & Apply'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Legacy Workspace Drill-Down Drawer */}
      {selectedWorkspace && isAuthorizedOwner && (
        <div className="fixed inset-0 z-50 flex justify-end overflow-hidden">
          <div
            className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs"
            onClick={() => setSelectedWorkspace(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-full max-w-full sm:max-w-xl bg-white h-full border-l border-slate-200 shadow-2xl flex flex-col overflow-hidden">
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 font-display truncate">
                  {selectedWorkspace.name}
                </h2>
                <p className="text-xs text-slate-500 truncate mt-0.5">
                  {selectedWorkspace.ownerName} · {selectedWorkspace.ownerEmail}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedWorkspace(null)}
                aria-label="Close workspace inspector"
                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-6">
              {(() => {
                const matchedOwner =
                  directoryByWorkspaceId.get(selectedWorkspace.id) ||
                  usersDirectory.find(
                    (u) =>
                      u.workspaceId === selectedWorkspace.id ||
                      u.uid === selectedWorkspace.ownerUid ||
                      u.uid === selectedWorkspace.ownerId
                  );
                const fullName =
                  matchedOwner?.displayName || selectedWorkspace.ownerName || 'Workspace Owner';
                const emailAddress =
                  matchedOwner?.email || selectedWorkspace.ownerEmail || '—';
                const workspaceName =
                  selectedWorkspace.name || matchedOwner?.workspaceName || 'Unnamed Workspace';
                return (
                  <div
                    data-testid="inspector-customer-identity"
                    className="p-3.5 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="text-[11px] font-medium text-slate-500 block">Full Name</span>
                      <span className="font-semibold text-slate-900 truncate block mt-0.5">
                        {fullName}
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-[11px] font-medium text-slate-500 block">Email</span>
                      <span className="font-medium text-slate-800 truncate block mt-0.5">
                        {emailAddress}
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-[11px] font-medium text-slate-500 block">
                        Workspace Name
                      </span>
                      <span className="font-semibold text-slate-900 truncate block mt-0.5">
                        {workspaceName}
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-[11px] font-medium text-slate-500 block">
                        Workspace ID
                      </span>
                      <span className="font-mono text-slate-700 truncate block mt-0.5">
                        {selectedWorkspace.id}
                      </span>
                    </div>
                  </div>
                );
              })()}

              <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                <div className="text-xs">
                  <span className="font-medium text-slate-900">Account Status: </span>
                  <span className={selectedWorkspace.suspended ? 'text-red-700 font-semibold' : 'text-emerald-700 font-semibold'}>
                    {selectedWorkspace.suspended ? 'Suspended' : 'Active'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isMasterAdmin && (
                    <button
                      type="button"
                      data-testid="admin-purge-seeded-btn"
                      disabled={purgingWorkspaceId === selectedWorkspace.id}
                      onClick={() => void handlePurgeWorkspaceSeededData(selectedWorkspace.id)}
                      className="px-3 py-1.5 text-xs font-medium text-amber-900 bg-amber-100 hover:bg-amber-200 border border-amber-300 disabled:opacity-50 rounded-lg cursor-pointer"
                    >
                      {purgingWorkspaceId === selectedWorkspace.id
                        ? 'Purging Mock Data...'
                        : 'Purge All Mock / Seeded Data'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleToggleWorkspaceSuspension(selectedWorkspace)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg cursor-pointer ${
                      selectedWorkspace.suspended
                        ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                        : 'bg-red-700 text-white hover:bg-red-800'
                    }`}
                  >
                    {selectedWorkspace.suspended ? 'Reactivate Account' : 'Suspend Account'}
                  </button>
                </div>
              </div>

              {purgeFeedback && purgeFeedback.workspaceId === selectedWorkspace.id && (
                <div
                  data-testid="admin-purge-feedback"
                  className={`p-3 border rounded-lg text-xs ${
                    purgeFeedback.type === 'success'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-900'
                  }`}
                >
                  {purgeFeedback.message}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-3.5 border border-slate-200 bg-slate-50/70 rounded-lg">
                  <span className="text-xs text-slate-500 block">CRM Record Isolation</span>
                  <span className="text-sm font-semibold text-slate-900 block mt-0.5">
                    BYOS Customer Storage (Zero CRM records in Firestore)
                  </span>
                  <span className="text-[11px] text-slate-500 block mt-1">
                    Contacts, deals, companies, quotes, activities, and team business logs live strictly in the customer&apos;s partitioned BYOS folder.
                  </span>
                </div>
                <div className="p-3.5 border border-slate-200 rounded-lg">
                  <span className="text-xs text-slate-500 block">Monthly Goal</span>
                  <span className="text-sm font-bold text-slate-900 font-mono tabular-nums mt-0.5 block">
                    {formatCurrency(selectedWorkspace.monthlyGoal, selectedWorkspace.currency)}
                  </span>
                  <span className="text-[11px] text-slate-500 block mt-1">
                    {loadingStats ? 'Checking...' : 'Partitioned BYOS v2 enforced'}
                  </span>
                </div>
              </div>

              <div className="space-y-2 text-xs text-slate-600 border-t border-slate-200 pt-4">
                <p>
                  <span className="font-medium text-slate-900">Workspace UID:</span>{' '}
                  <span className="font-mono">{selectedWorkspace.id}</span>
                </p>
                <p className="flex items-center gap-2">
                  <span className="font-medium text-slate-900">Industry &amp; BYOS Storage:</span>
                  <span>{selectedWorkspace.industry}</span>
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded border ${
                      getByosBadgeMeta(selectedWorkspace.storageProvider, selectedWorkspace.storageConnected)
                        .badgeClass
                    }`}
                  >
                    {getByosBadgeMeta(selectedWorkspace.storageProvider, selectedWorkspace.storageConnected)
                      .label}
                  </span>
                </p>
                <p>
                  <span className="font-medium text-slate-900">Created:</span>{' '}
                  <span className="font-mono tabular-nums">
                    {selectedWorkspace.createdAt.toLocaleString()}
                  </span>
                </p>
              </div>

              {(() => {
                const matchedOwner =
                  directoryByWorkspaceId.get(selectedWorkspace.id) ||
                  usersDirectory.find(
                    (u) =>
                      u.workspaceId === selectedWorkspace.id ||
                      u.uid === selectedWorkspace.ownerUid ||
                      u.uid === selectedWorkspace.ownerId
                  );
                if (!matchedOwner) return null;
                const lines = matchedOwner.entitlementLines ?? [];
                // Consume server-separated subscriptionPasses & extraSeatAddons directly
                const passLines =
                  matchedOwner.subscriptionPasses ??
                  lines.filter((line) => line.kind === 'pass' || line.kind === 'admin_grant');
                const seatLines =
                  matchedOwner.extraSeatAddons ??
                  lines.filter((line) => line.kind === 'extra_seats');

                const activePasses = passLines.filter((line) => line.status === 'active');
                const queuedPasses = passLines.filter((line) => line.status === 'scheduled');
                const historicalPasses = passLines.filter(
                  (line) => line.status !== 'active' && line.status !== 'scheduled'
                );

                const activePassesCount =
                  typeof matchedOwner.activePassesCount === 'number'
                    ? matchedOwner.activePassesCount
                    : activePasses.length;
                const queuedPassesCount =
                  typeof matchedOwner.queuedPassesCount === 'number'
                    ? matchedOwner.queuedPassesCount
                    : queuedPasses.length;
                const activeExtraSeatsCount =
                  typeof matchedOwner.activeExtraSeatsCount === 'number'
                    ? matchedOwner.activeExtraSeatsCount
                    : seatLines
                        .filter((line) => line.status === 'active' || line.status === 'scheduled')
                        .reduce((sum, l) => sum + Math.max(0, l.seats), 0);

                const liveSeats = seatLines.filter(
                  (line) => line.status === 'active' || line.status === 'scheduled'
                );
                const expiredSeats = seatLines.filter(
                  (line) => line.status !== 'active' && line.status !== 'scheduled'
                );
                const lifecycleTimeline = matchedOwner.lifecycleTimeline ?? [];

                const renderEntitlementRow = (
                  line: (typeof lines)[number],
                  allowCancelPack: boolean
                ) => {
                  const statusTone =
                    line.status === 'active'
                      ? 'text-emerald-700'
                      : line.status === 'scheduled'
                        ? 'text-blue-700'
                        : line.status === 'refunded'
                          ? 'text-red-700'
                          : line.status === 'cancelled'
                            ? 'text-rose-700'
                            : 'text-slate-500';
                  const originLabel =
                    line.origin === 'bug_bounty'
                      ? 'Bug Bounty'
                      : line.origin === 'giveaway'
                        ? 'Free Giveaway'
                        : line.origin === 'legacy'
                          ? 'Legacy'
                          : 'Dodo';
                  const startLabel = formatShortDate(line.startsAt);
                  const endLabel = line.expiresAt ? formatShortDate(line.expiresAt) : '—';
                  const amountLabel =
                    line.amountCents > 0
                      ? `$${(line.amountCents / 100).toFixed(2)}`
                      : '$0.00 (Free)';
                  const canCancelQueuedPack =
                    allowCancelPack &&
                    line.status === 'scheduled' &&
                    line.kind !== 'extra_seats';
                  return (
                    <div
                      key={line.entitlementId}
                      data-testid={`inspector-entitlement-row-${line.entitlementId}`}
                      className="p-3 text-xs space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-semibold text-slate-900">
                            {line.planName}
                          </span>
                          <span className={`font-semibold uppercase text-[11px] ${statusTone}`}>
                            {line.status}
                          </span>
                        </div>
                        {canCancelQueuedPack && (
                          <button
                            type="button"
                            data-testid={`cancel-queued-pack-${line.entitlementId}`}
                            onClick={() =>
                              openPlanConfirmation({
                                user: matchedOwner,
                                action: 'cancel_entitlement',
                                cancelEntitlementId: line.entitlementId,
                                label: `Cancel Queued Pack (${line.planName})`,
                                payload: {},
                              })
                            }
                            className="h-7 px-2.5 text-[11px] font-semibold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-md whitespace-nowrap cursor-pointer"
                          >
                            Cancel Pack
                          </button>
                        )}
                      </div>
                      <p className="text-[11px] font-mono tabular-nums text-slate-600">
                        {line.billingCategory === 'monthly' ? 'Monthly (30-Day)' : 'Multi-Year'} ·{' '}
                        {originLabel} · {line.seats} {line.seats === 1 ? 'seat' : 'seats'}
                        {line.kind !== 'extra_seats' ? ` · ${line.durationDays}d` : ''} · {amountLabel}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums text-slate-500">
                        {line.kind === 'extra_seats' ? 'Pool Expiry: ' : 'Window: '}
                        {startLabel} &rarr; {endLabel}
                        {line.reason ? ` · ${line.reason}` : ''}
                      </p>
                    </div>
                  );
                };

                const giftPackPresets: Array<{
                  id: string;
                  title: string;
                  subtitle: string;
                  tier: 'custom' | 'starter' | 'team' | 'growth' | 'enterprise';
                  baseSeats: number;
                  durationDays: number;
                  confirmLabel: string;
                }> = [
                  {
                    id: 'custom',
                    title: '30-Day Pass',
                    subtitle: '+30d · 5 seats',
                    tier: 'custom',
                    baseSeats: 5,
                    durationDays: 30,
                    confirmLabel: '30-Day Pass (+30 Days · 5 seats)',
                  },
                  {
                    id: 'starter',
                    title: '1-Year Starter',
                    subtitle: '+365d · 3 seats',
                    tier: 'starter',
                    baseSeats: 3,
                    durationDays: 365,
                    confirmLabel: '1-Year Starter (+365 Days · 3 seats)',
                  },
                  {
                    id: 'team',
                    title: '2-Year Small Team',
                    subtitle: '+730d · 10 seats',
                    tier: 'team',
                    baseSeats: 10,
                    durationDays: 730,
                    confirmLabel: '2-Year Small Team (+730 Days · 10 seats)',
                  },
                  {
                    id: 'growth',
                    title: '2-Year Growing Co.',
                    subtitle: '+730d · 30 seats',
                    tier: 'growth',
                    baseSeats: 30,
                    durationDays: 730,
                    confirmLabel: '2-Year Growing Company (+730 Days · 30 seats)',
                  },
                  {
                    id: 'enterprise',
                    title: '2-Year Enterprise',
                    subtitle: '+730d · 100 seats',
                    tier: 'enterprise',
                    baseSeats: 100,
                    durationDays: 730,
                    confirmLabel: '2-Year Enterprise (+730 Days · 100 seats)',
                  },
                ];

                return (
                  <div className="space-y-5">
                    {/* All-5-Pack 1-Click Gift Buttons */}
                    <div
                      data-testid="inspector-gift-packs"
                      className="p-3.5 bg-blue-50/50 border border-blue-200 rounded-xl space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-900 inline-flex items-center gap-1.5">
                          <Gift className="w-3.5 h-3.5 text-blue-600" />
                          <span>1-Click Free Giveaway Grants</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedWorkspace(null);
                            openManagingUser(matchedOwner);
                          }}
                          className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
                        >
                          Open Full Plan Drawer
                        </button>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {giftPackPresets.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            data-testid={`inspector-gift-pack-${preset.id}`}
                            onClick={() =>
                              openPlanConfirmation({
                                user: matchedOwner,
                                action: 'grant_plan',
                                label: preset.confirmLabel,
                                payload: {
                                  action: 'grant_plan',
                                  tier: preset.tier,
                                  baseSeats: preset.baseSeats,
                                  extraSeats: 0,
                                  durationDays: preset.durationDays,
                                },
                              })
                            }
                            className="p-2 text-left bg-white hover:bg-blue-50 border border-slate-200 hover:border-blue-300 rounded-lg cursor-pointer transition-colors"
                          >
                            <p className="text-xs font-semibold text-slate-900 truncate">
                              {preset.title}
                            </p>
                            <p className="text-[11px] font-mono tabular-nums text-blue-700 mt-0.5">
                              {preset.subtitle}
                            </p>
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* 1. Subscription Passes (Active · Queued · Historical) */}
                    <div
                      data-testid="inspector-subscription-passes"
                      className="space-y-3 border-t border-slate-200 pt-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-slate-900">
                          Subscription Passes ({activePassesCount} active · {queuedPassesCount}{' '}
                          queued)
                        </h3>
                        <span className="text-[11px] font-mono tabular-nums text-slate-500">
                          {passLines.length} total
                        </span>
                      </div>

                      {activePasses.length === 0 && queuedPasses.length === 0 ? (
                        <p className="text-xs text-slate-500">
                          No active or queued subscription passes on this workspace.
                        </p>
                      ) : (
                        <div className="space-y-3">
                          {activePasses.length > 0 && (
                            <div className="space-y-1.5">
                              <p className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">
                                Active ({activePasses.length})
                              </p>
                              <div className="border border-emerald-200/80 bg-emerald-50/15 rounded-lg divide-y divide-slate-100">
                                {activePasses.map((line) => renderEntitlementRow(line, false))}
                              </div>
                            </div>
                          )}
                          {queuedPasses.length > 0 && (
                            <div className="space-y-1.5">
                              <p className="text-[11px] font-semibold uppercase tracking-wide text-blue-700">
                                Queued ({queuedPasses.length})
                              </p>
                              <div className="border border-blue-200/80 rounded-lg divide-y divide-slate-100">
                                {queuedPasses.map((line) => renderEntitlementRow(line, true))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {historicalPasses.length > 0 && (
                        <div className="border border-slate-200 rounded-lg overflow-hidden">
                          <button
                            type="button"
                            data-testid="inspector-historical-entitlements-toggle"
                            onClick={() => setShowHistoricalEntitlements((prev) => !prev)}
                            className="w-full px-3 py-2 bg-slate-50 hover:bg-slate-100 text-left text-xs font-medium text-slate-700 flex items-center justify-between gap-2 cursor-pointer"
                          >
                            <span>
                              Historical Passes ({historicalPasses.length} overridden / cancelled /
                              expired / refunded)
                            </span>
                            <ChevronRight
                              className={`w-3.5 h-3.5 text-slate-500 transition-transform ${
                                showHistoricalEntitlements ? 'rotate-90' : ''
                              }`}
                            />
                          </button>
                          {showHistoricalEntitlements && (
                            <div
                              data-testid="inspector-historical-entitlements-list"
                              className="divide-y divide-slate-100 border-t border-slate-200 bg-white"
                            >
                              {historicalPasses.map((line) => renderEntitlementRow(line, false))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* 2. Extra Seat Add-Ons (Monthly & Multi-Year) */}
                    <div
                      data-testid="inspector-extra-seats"
                      className="space-y-3 border-t border-slate-200 pt-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-slate-900">
                          Extra Seat Add-Ons (Monthly &amp; Multi-Year)
                        </h3>
                        <span className="text-[11px] font-mono tabular-nums text-slate-500">
                          {activeExtraSeatsCount} active seats · {liveSeats.length} active/pooled ·{' '}
                          {expiredSeats.length} expired
                        </span>
                      </div>

                      {seatLines.length === 0 ? (
                        <p className="text-xs text-slate-500">
                          No Monthly or Multi-Year extra-seat add-ons purchased on this workspace.
                        </p>
                      ) : (
                        <div className="space-y-3">
                          {liveSeats.length > 0 && (
                            <div className="space-y-1.5">
                              <p className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">
                                Active &amp; Pooled ({liveSeats.length})
                              </p>
                              <div className="border border-emerald-200/80 bg-emerald-50/10 rounded-lg divide-y divide-slate-100">
                                {liveSeats.map((line) => renderEntitlementRow(line, false))}
                              </div>
                            </div>
                          )}
                          {expiredSeats.length > 0 && (
                            <div className="space-y-1.5">
                              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                                Expired / Closed Extra Seats ({expiredSeats.length})
                              </p>
                              <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 bg-slate-50/40">
                                {expiredSeats.map((line) => renderEntitlementRow(line, false))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* 3. Complete Chronological Activity & Billing Timeline */}
                    <div
                      data-testid="inspector-lifecycle-timeline"
                      className="space-y-3 border-t border-slate-200 pt-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-slate-900">
                          Complete Activity &amp; Billing Timeline ({lifecycleTimeline.length})
                        </h3>
                        <span className="text-[11px] font-mono tabular-nums text-slate-400">
                          Chronological Ledger
                        </span>
                      </div>

                      {lifecycleTimeline.length === 0 ? (
                        <p className="text-xs text-slate-500">
                          No purchase, giveaway, override, cancellation, or refund events recorded yet.
                        </p>
                      ) : (
                        <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 bg-white">
                          {lifecycleTimeline.map((entry) => {
                            const statusTone =
                              entry.eventType === 'pass_refunded' ||
                              entry.eventType === 'pass_cancelled'
                                ? 'text-rose-700'
                                : entry.eventType === 'giveaway_granted'
                                  ? 'text-blue-700'
                                  : entry.eventType === 'plan_overridden' ||
                                      entry.eventType === 'pass_expired'
                                    ? 'text-slate-600'
                                    : 'text-emerald-700';
                            const formattedAmount =
                              entry.amountCents < 0
                                ? `-$${(Math.abs(entry.amountCents) / 100).toFixed(2)}`
                                : `$${(entry.amountCents / 100).toFixed(2)}`;
                            return (
                              <div
                                key={entry.id}
                                data-testid={`timeline-event-${entry.id}`}
                                className="p-3 text-xs space-y-1"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className="font-semibold text-slate-900 truncate">
                                      {entry.title}
                                    </span>
                                    <span className={`font-semibold text-[11px] ${statusTone}`}>
                                      {entry.status}
                                    </span>
                                  </div>
                                  <span
                                    className={`font-mono tabular-nums font-semibold ${
                                      entry.amountCents < 0 ? 'text-rose-700' : 'text-slate-900'
                                    }`}
                                  >
                                    {formattedAmount}
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500">
                                  <span>{formatExactTimestamp(entry.timestampIso)}</span>
                                  <span className="truncate max-w-[220px]">
                                    ID: {entry.referenceId}
                                  </span>
                                </div>
                                {entry.detail && (
                                  <p className="text-[11px] text-slate-600">{entry.detail}</p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              <div className="space-y-3 border-t border-slate-200 pt-4">
                <h3 className="text-xs font-semibold text-slate-900">
                  Recent Workspace Events ({selectedWorkspaceEvents.length})
                </h3>
                {selectedWorkspaceEvents.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No activity recorded yet for this workspace.
                  </p>
                ) : (
                  <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {selectedWorkspaceEvents.map((ev) => {
                      const display = getActionDisplay(ev.action);
                      return (
                        <div key={ev.id} className="p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className={display.toneClass}>{display.label}</span>
                            <span className="font-mono tabular-nums text-slate-400">
                              {formatExactTimestamp(ev.createdAt)}
                            </span>
                          </div>
                          <p className="text-slate-700 truncate">{ev.entityName}</p>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500 font-mono truncate">
                UID: {selectedWorkspace.id}
              </span>
              <button
                type="button"
                onClick={() => setSelectedWorkspace(null)}
                className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
