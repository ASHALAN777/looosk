import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  Award,
  BarChart3,
  Bell,
  Briefcase,
  Check,
  Copy,
  Edit3,
  Eye,
  GitBranch,
  Lock,
  Mail,
  RefreshCw,
  Send,
  Share2,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { TeamAiAllocationPanel } from './TeamAiAllocationPanel';
import { TeamDepartureWizard } from './TeamDepartureWizard';
import { ReopenDealModal } from './ReopenDealModal';
import { SectionHeader } from './SectionHeader';
import type { SelectedRecord } from './RecordDetailDrawer';
import type { CrmActions } from '../hooks/useCrmData';
import type { WorkspaceBillingSummary } from '../lib/billingPlans';
import { getAuthRequestHeaders } from '../lib/authHeaders';
import { canReopenDeal, isClosedDealStatus, resolveReopenStage } from '../lib/dealLockSecurity';
import { listEmailSenders } from '../lib/emailSendersClient';
import {
  canPerformCustomRoleAction,
  type EffectiveCustomRolePermissions,
} from '../lib/customRoleEnforcement';
import { canManageTeam, UserAccessContext } from '../lib/rbac';
import { resolveTeamHubSeatMetrics } from '../lib/seatDisplay';
import { offsetDaysISO } from '../utils/formatters';
import {
  Activity,
  ALLOWED_CUSTOM_ROLE_PERMISSIONS,
  AuthoritativeSeatBreakdown,
  CUSTOM_ROLE_PERMISSION_GROUPS,
  CUSTOM_ROLE_PERMISSION_LABELS,
  Company,
  CompanyCustomRole,
  Contact,
  CrmFileLink,
  CurrencyCode,
  CustomRolePermissionGroupId,
  CustomRolePermissionKey,
  Deal,
  EmailSenderAccountPublic,
  InterfaceMode,
  LeadAssignmentRecord,
  MemberRevenueAttestation,
  NavSection,
  OwnershipTransferCoordination,
  Quote,
  ScopedShareCoordination,
  StaffInvite,
  TeamActivityItem,
  TeamMember,
  TeamMemberDirectoryEntry,
  TeamNotificationItem,
  TeamSettingsDoc,
  Workspace,
  WorkspaceMember,
  normalizeCustomRolePermissions,
} from '../types/crm';
import { convertToBaseCurrency } from '../utils/currency';
import { formatCurrency, formatShortDate } from '../utils/formatters';

export type TeamHubSectionId =
  | 'team-overview'
  | 'team-members'
  | 'team-roles'
  | 'team-collaboration'
  | 'team-performance';

interface TeamHubViewProps {
  activeSection: TeamHubSectionId;
  interfaceMode: InterfaceMode;
  onSelectSection: (section: NavSection) => void;
  workspace: Workspace | null;
  accessContext: UserAccessContext;
  effectivePermissions?: EffectiveCustomRolePermissions;
  billingSummary: WorkspaceBillingSummary;
  workspaceMembers: WorkspaceMember[];
  inviteCodes: StaffInvite[];
  teamMembers: TeamMember[];
  teamDirectoryMembers: TeamMemberDirectoryEntry[];
  teamCustomRoles: CompanyCustomRole[];
  teamShares: ScopedShareCoordination[];
  leadAssignments: LeadAssignmentRecord[];
  ownershipTransfers: OwnershipTransferCoordination[];
  teamSettings: TeamSettingsDoc;
  teamNotifications: TeamNotificationItem[];
  teamActivity: TeamActivityItem[];
  teamSeats: AuthoritativeSeatBreakdown | null;
  teamPerformanceAttestations: MemberRevenueAttestation[];
  contacts: Contact[];
  deals: Deal[];
  companies: Company[];
  activities?: Activity[];
  quotes?: Quote[];
  fileLinks?: CrmFileLink[];
  byosConnected?: boolean;
  actions: CrmActions;
  currency: CurrencyCode;
  isDemoMode?: boolean;
  isAuthenticated?: boolean;
  isPlanLocked?: boolean;
  emailSenders?: EmailSenderAccountPublic[];
  onNavigateBilling?: () => void;
  onNavigateEmailIntegrations?: () => void;
  onNavigateStorage?: () => void;
  onOpenUpgradeModal?: () => void;
  onSelectRecord?: (record: SelectedRecord) => void;
}

type TeamHubSubTabId = TeamHubSectionId | 'team-ai' | 'team-departure';

const SECTION_TABS: {
  id: TeamHubSubTabId;
  label: string;
  completeLabel: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'team-overview', label: 'Team Activity & Audit History', completeLabel: 'Activity & Audit', shortLabel: 'Activity', icon: Users },
  { id: 'team-members', label: 'Members & Invites', completeLabel: 'Members & Invites', shortLabel: 'Members', icon: UserPlus },
  { id: 'team-roles', label: 'Roles & Permissions', completeLabel: 'Roles & Permissions', shortLabel: 'Roles', icon: Shield },
  { id: 'team-ai', label: 'AI Access & Allocation', completeLabel: 'AI Access', shortLabel: 'AI Access', icon: Sparkles },
  { id: 'team-departure', label: 'Team Departure & Reassignment', completeLabel: 'Departure', shortLabel: 'Departure', icon: UserMinus },
  { id: 'team-collaboration', label: 'Lead & Deal Collaboration', completeLabel: 'Collaboration', shortLabel: 'Collaborate', icon: Share2 },
  { id: 'team-performance', label: 'Performance & Revenue', completeLabel: 'Performance & Revenue', shortLabel: 'Performance', icon: Award },
];

const SHAREABLE_FIELDS = ['title', 'firstName', 'lastName', 'email', 'phone', 'companyName', 'value', 'stage', 'status', 'notes'];

const CUSTOM_ROLE_GROUP_ICONS: Record<
  CustomRolePermissionGroupId,
  React.ComponentType<{ className?: string }>
> = {
  crm_operations: Briefcase,
  team_collaboration: Users,
  sales_management: GitBranch,
  analytics: BarChart3,
  team_administration: ShieldCheck,
};

const DEFAULT_CUSTOM_ROLE_PERMISSIONS: CustomRolePermissionKey[] = [
  'create_leads',
  'share_records',
];

export const TeamHubView: React.FC<TeamHubViewProps> = ({
  activeSection,
  interfaceMode,
  onSelectSection,
  workspace,
  accessContext,
  effectivePermissions,
  billingSummary,
  workspaceMembers,
  inviteCodes,
  teamMembers,
  teamDirectoryMembers,
  teamCustomRoles,
  teamShares,
  leadAssignments,
  ownershipTransfers,
  teamSettings,
  teamNotifications,
  teamActivity,
  teamSeats,
  teamPerformanceAttestations,
  contacts,
  deals,
  companies,
  activities = [],
  quotes = [],
  fileLinks = [],
  byosConnected = false,
  actions,
  currency,
  isDemoMode = false,
  isAuthenticated = false,
  isPlanLocked = false,
  emailSenders: propEmailSenders,
  onNavigateBilling,
  onNavigateEmailIntegrations,
  onNavigateStorage,
  onOpenUpgradeModal,
  onSelectRecord,
}) => {
  const isSimple = interfaceMode === 'simple';
  const isCompanyAdmin = isDemoMode || canManageTeam(accessContext);
  const resolvedEffectivePermissions: EffectiveCustomRolePermissions = effectivePermissions || {
    isCompanyAdmin,
    hasCustomRole: false,
    customRoleId: null,
    customRoleName: null,
    permissions: isCompanyAdmin ? [...ALLOWED_CUSTOM_ROLE_PERMISSIONS] : [],
  };
  const canInviteMembers = canPerformCustomRoleAction(resolvedEffectivePermissions, 'invite_team_members');
  const canSuspendMembers = canPerformCustomRoleAction(resolvedEffectivePermissions, 'suspend_team_members');
  const canManageRoles = canPerformCustomRoleAction(resolvedEffectivePermissions, 'manage_custom_roles');
  const canShareRecords = canPerformCustomRoleAction(resolvedEffectivePermissions, 'share_records');
  const canAcceptAssignments = canPerformCustomRoleAction(resolvedEffectivePermissions, 'accept_assignments');
  const canTransferRecords = canPerformCustomRoleAction(resolvedEffectivePermissions, 'transfer_records');
  const canAssignLeads = canPerformCustomRoleAction(resolvedEffectivePermissions, 'assign_leads');
  const canViewTeamPerformance = canPerformCustomRoleAction(resolvedEffectivePermissions, 'view_team_performance');
  const canViewCompanyRevenue = canPerformCustomRoleAction(resolvedEffectivePermissions, 'view_company_revenue');
  const [localSubTab, setLocalSubTab] = useState<'team-ai' | 'team-departure' | null>(null);
  const displayedSection: TeamHubSubTabId = localSubTab || activeSection;
  const [selectedOversightUid, setSelectedOversightUid] = useState<string | null>(null);
  const [pendingReopenDeal, setPendingReopenDeal] = useState<Deal | null>(null);

  const [refreshing, setRefreshing] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  // Members & Invites state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [fetchedEmailSenders, setFetchedEmailSenders] = useState<EmailSenderAccountPublic[]>([]);
  const [selectedInviteSenderId, setSelectedInviteSenderId] = useState<string>('');
  const [inviteRecipientOverrides, setInviteRecipientOverrides] = useState<Record<string, string>>({});
  const [sendingInviteId, setSendingInviteId] = useState<string | null>(null);
  const [confirmResendInviteId, setConfirmResendInviteId] = useState<string | null>(null);

  React.useEffect(() => {
    if (propEmailSenders || isDemoMode || !workspace?.id) return;
    let active = true;
    void listEmailSenders(workspace.id)
      .then((rows) => {
        if (active) setFetchedEmailSenders(rows);
      })
      .catch(() => {
        // Non-fatal fallback
      });
    return () => {
      active = false;
    };
  }, [propEmailSenders, isDemoMode, workspace?.id]);

  const emailSenders = propEmailSenders ?? fetchedEmailSenders;
  const usableEmailSenders = useMemo(
    () => emailSenders.filter((s) => s.status === 'connected'),
    [emailSenders]
  );

  React.useEffect(() => {
    if (selectedInviteSenderId && emailSenders.some((s) => s.id === selectedInviteSenderId)) {
      return;
    }
    const def =
      usableEmailSenders.find((s) => s.isDefault) ||
      usableEmailSenders[0] ||
      emailSenders.find((s) => s.isDefault) ||
      emailSenders[0];
    if (def) {
      setSelectedInviteSenderId(def.id);
    }
  }, [emailSenders, usableEmailSenders, selectedInviteSenderId]);

  // Custom Role builder state
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [roleName, setRoleName] = useState('');
  const [roleDescription, setRoleDescription] = useState('');
  const [rolePermissions, setRolePermissions] = useState<CustomRolePermissionKey[]>(
    DEFAULT_CUSTOM_ROLE_PERMISSIONS
  );
  const [editingRemovedLegacy, setEditingRemovedLegacy] = useState<string[]>([]);
  const [savingRole, setSavingRole] = useState(false);

  // Collaboration: Share state
  const [shareEntityType, setShareEntityType] = useState<'deal' | 'contact' | 'company'>('deal');
  const [shareEntityId, setShareEntityId] = useState('');
  const [shareScope, setShareScope] = useState<'single' | 'selected' | 'all'>('single');
  const [sharePermission, setSharePermission] = useState<'view' | 'edit'>('edit');
  const [shareRecipientUids, setShareRecipientUids] = useState<string[]>([]);
  const [shareFields, setShareFields] = useState<string[]>(['title', 'companyName', 'value', 'stage', 'email', 'phone']);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [previewedShare, setPreviewedShare] = useState<{
    share: ScopedShareCoordination;
    payload?: Record<string, unknown>;
  } | null>(null);

  // Collaboration: Lead Assignment state
  const [assignLeadId, setAssignLeadId] = useState('');
  const [assignMode, setAssignMode] = useState<'manual' | 'manager_selected' | 'round_robin'>('manual');
  const [assignTargetUid, setAssignTargetUid] = useState('');
  const [assignBusy, setAssignBusy] = useState(false);

  // Collaboration: Ownership Transfer state
  const [transferEntityType, setTransferEntityType] = useState<'deal' | 'contact' | 'company'>('deal');
  const [transferEntityId, setTransferEntityId] = useState('');
  const [transferTargetUid, setTransferTargetUid] = useState('');
  const [transferBusyId, setTransferBusyId] = useState<string | null>(null);
  const [pulledTransferPreview, setPulledTransferPreview] = useState<{
    transfer: OwnershipTransferCoordination;
    computedSha256: string;
    payload: Record<string, unknown>;
  } | null>(null);

  const [aiAccessByUid, setAiAccessByUid] = useState<Record<string, boolean>>({});
  const [aiAccessLoading, setAiAccessLoading] = useState(false);
  const [togglingAiUid, setTogglingAiUid] = useState<string | null>(null);
  const [aiWalletRefreshTick, setAiWalletRefreshTick] = useState(0);

  const notify = (msg: string) => {
    setBannerError(null);
    setBannerNotice(msg);
  };
  const fail = (err: unknown, fallback: string) => {
    setBannerNotice(null);
    setBannerError(err instanceof Error ? err.message : fallback);
  };

  React.useEffect(() => {
    if (!isCompanyAdmin || isDemoMode || !isAuthenticated || !workspace?.id || workspace.id === 'local') {
      return;
    }
    let active = true;
    setAiAccessLoading(true);
    void (async () => {
      try {
        const headers = await getAuthRequestHeaders();
        const memberUidsParam = workspaceMembers
          .map((m) => m.uid)
          .filter(Boolean)
          .join(',');
        const wsUrl = memberUidsParam
          ? `/api/workspaces/${encodeURIComponent(workspace.id)}/ai-wallets?memberUids=${encodeURIComponent(memberUidsParam)}`
          : `/api/workspaces/${encodeURIComponent(workspace.id)}/ai-wallets`;
        const res = await fetch(wsUrl, { headers });
        const data = await res.json().catch(() => ({}));
        if (!active || !res.ok || !Array.isArray(data.wallets)) return;
        const nextMap: Record<string, boolean> = {};
        for (const row of data.wallets as Array<{ uid?: string; aiAccessEnabled?: boolean }>) {
          if (row?.uid) {
            nextMap[row.uid] = row.aiAccessEnabled !== false;
          }
        }
        setAiAccessByUid(nextMap);
      } catch {
        // Non-fatal; individual panel can refresh explicitly
      } finally {
        if (active) setAiAccessLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [isCompanyAdmin, isDemoMode, isAuthenticated, workspace?.id, workspaceMembers, aiWalletRefreshTick]);

  const handleToggleMemberAiAccess = async (
    member: TeamMemberDirectoryEntry,
    nextEnabled: boolean
  ) => {
    if (!isCompanyAdmin || togglingAiUid) return;
    if (isPlanLocked) {
      fail(new Error('Workspace pass is inactive. Renew in Pricing & Billing first.'), 'Action blocked.');
      return;
    }
    if (isDemoMode || !isAuthenticated || !workspace?.id || workspace.id === 'local') {
      setAiAccessByUid((prev) => ({ ...prev, [member.uid]: nextEnabled }));
      notify(
        nextEnabled
          ? `Enabled AI access for ${member.displayName} (Demo preview).`
          : `Disabled AI access for ${member.displayName} (Demo preview). CRM, email, calendar, and wallet credits remain intact.`
      );
      return;
    }
    setTogglingAiUid(member.uid);
    try {
      const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(workspace.id)}/ai-wallets/${encodeURIComponent(member.uid)}/access`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ aiAccessEnabled: nextEnabled }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Unable to update staff AI access.');
      }
      setAiAccessByUid((prev) => ({ ...prev, [member.uid]: nextEnabled }));
      setAiWalletRefreshTick((t) => t + 1);
      notify(
        nextEnabled
          ? `Enabled AI access for ${member.displayName}.`
          : `Disabled AI access for ${member.displayName}. CRM, email, calendar, and wallet balance remain intact.`
      );
    } catch (err) {
      fail(err, 'Unable to update staff AI access.');
    } finally {
      setTogglingAiUid(null);
    }
  };

  // Unified Member Directory (API directory -> workspaceMembers -> Demo fallback from teamMembers)
  const directoryMembers = useMemo<TeamMemberDirectoryEntry[]>(() => {
    if (teamDirectoryMembers.length > 0) return teamDirectoryMembers;
    if (workspaceMembers.length > 0) {
      return workspaceMembers.map((m) => ({
        uid: m.uid,
        email: m.email,
        displayName: m.displayName,
        workspaceId: m.workspaceId,
        companyId: m.companyId,
        systemRole: m.role,
        customRoleId: null,
        customRoleName: null,
        status: m.status,
        joinedAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
        updatedAt: m.updatedAt instanceof Date ? m.updatedAt.toISOString() : String(m.updatedAt),
      }));
    }
    const ownerEntry: TeamMemberDirectoryEntry = {
      uid: workspace?.ownerId || 'local',
      email: workspace?.ownerEmail || 'owner@veylo-crm.local',
      displayName: workspace?.ownerName || 'Workspace Owner',
      workspaceId: workspace?.id || 'local',
      companyId: workspace?.companyId || workspace?.id || 'local',
      systemRole: 'company_admin',
      customRoleId: null,
      customRoleName: null,
      status: 'active',
      joinedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const staffEntries: TeamMemberDirectoryEntry[] = teamMembers
      .filter((tm) => tm.email.toLowerCase() !== ownerEntry.email.toLowerCase())
      .map((tm) => ({
        uid: tm.id || `rep_${tm.email.split('@')[0]}`,
        email: tm.email,
        displayName: tm.name,
        workspaceId: workspace?.id || 'local',
        companyId: workspace?.companyId || workspace?.id || 'local',
        systemRole: tm.systemRole || 'company_staff',
        customRoleId: null,
        customRoleName: null,
        status: tm.active ? 'active' : 'suspended',
        joinedAt: tm.createdAt instanceof Date ? tm.createdAt.toISOString() : String(tm.createdAt),
        updatedAt: tm.updatedAt instanceof Date ? tm.updatedAt.toISOString() : String(tm.updatedAt),
      }));
    return [ownerEntry, ...staffEntries];
  }, [teamDirectoryMembers, workspaceMembers, workspace, teamMembers]);

  // Consistent seat & active member stats shared across Header, Overview KPI, and Members card
  const seats = useMemo(
    () =>
      resolveTeamHubSeatMetrics({
        teamSeats,
        billingSummary,
        directoryMembers,
        workspaceMembers,
        inviteCodes,
        ownerId: workspace?.ownerId,
        isDemoMode,
      }),
    [teamSeats, directoryMembers, workspaceMembers, workspace?.ownerId, inviteCodes, billingSummary, isDemoMode]
  );

  const currentUserUid = accessContext.uid || (isDemoMode ? 'local' : workspace?.ownerId || 'local');

  const activeTeammatePool = useMemo(() => {
    const others = directoryMembers.filter(
      (m) => m.status === 'active' && m.uid !== (workspace?.ownerId || 'local')
    );
    if (others.length > 0) return others;
    if (isDemoMode) {
      return [
        {
          uid: 'rep_elena',
          email: 'elena@veylo-crm.local',
          displayName: 'Elena Vance',
          workspaceId: workspace?.id || 'demo',
          companyId: workspace?.id || 'demo',
          systemRole: 'company_staff' as const,
          status: 'active' as const,
          joinedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          uid: 'rep_marcus',
          email: 'marcus@veylo-crm.local',
          displayName: 'Marcus Chen',
          workspaceId: workspace?.id || 'demo',
          companyId: workspace?.id || 'demo',
          systemRole: 'company_staff' as const,
          status: 'active' as const,
          joinedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ];
    }
    return directoryMembers.filter((m) => m.status === 'active');
  }, [directoryMembers, workspace?.ownerId, workspace?.id, isDemoMode]);

  // Transfers support Staff -> Staff AND Staff -> Company Admin (any active member other than current user)
  const transferTargetOptions = useMemo(() => {
    const candidates = directoryMembers.filter(
      (m) => m.status === 'active' && m.uid !== currentUserUid
    );
    if (candidates.length > 0) return candidates;
    return activeTeammatePool;
  }, [directoryMembers, currentUserUid, activeTeammatePool]);

  const memberNameByUid = useMemo(() => {
    const map = new Map<string, { displayName: string; email: string }>();
    for (const m of directoryMembers) {
      map.set(m.uid, { displayName: m.displayName || m.email, email: m.email });
    }
    for (const m of activeTeammatePool) {
      if (!map.has(m.uid)) {
        map.set(m.uid, { displayName: m.displayName || m.email, email: m.email });
      }
    }
    return map;
  }, [directoryMembers, activeTeammatePool]);

  const entityOptions = useMemo(() => {
    const buildList = (kind: 'deal' | 'contact' | 'company') => {
      if (kind === 'deal') {
        return deals.map((d) => ({
          id: d.id,
          label: `${d.title} (${formatCurrency(d.value, d.currencyCode || currency)})`,
          payload: d as unknown as Record<string, unknown>,
        }));
      }
      if (kind === 'contact') {
        return contacts.map((c) => ({
          id: c.id,
          label: `${c.firstName} ${c.lastName} — ${c.email || c.companyName || 'Lead'}`,
          payload: c as unknown as Record<string, unknown>,
        }));
      }
      return companies.map((co) => ({
        id: co.id,
        label: `${co.name}${co.industry ? ` (${co.industry})` : ''}`,
        payload: co as unknown as Record<string, unknown>,
      }));
    };
    return {
      share: buildList(shareEntityType),
      transfer: buildList(transferEntityType),
    };
  }, [deals, contacts, companies, shareEntityType, transferEntityType, currency]);

  const unreadNotificationsCount = useMemo(
    () => teamNotifications.filter((n) => !n.read).length,
    [teamNotifications]
  );

  // Auto-calculated Closed-Won Revenue & Team Deal Oversight across workspace members
  const companyRevenueSummary = useMemo(() => {
    const baseCurr = workspace?.baseCurrency || workspace?.currency || currency;
    const toBase = (d: Deal): number =>
      convertToBaseCurrency(
        Number(d.value) || 0,
        d.currencyCode || baseCurr,
        d.exchangeRateSnapshot,
        baseCurr
      ).baseAmount;

    const sevenDaysAheadIso = offsetDaysISO(7);
    const todayStartIso = offsetDaysISO(0);
    const pipelines = workspace?.pipelines || [];
    const firstStageByPipeline = new Map<string, string>();
    for (const p of pipelines) {
      const firstOpen = p.stages.find((s) => s.kind === 'open');
      if (firstOpen) firstStageByPipeline.set(p.id, firstOpen.stage);
    }

    const wonDeals = deals.filter((d) => d.status === 'Won');
    const openDeals = deals.filter((d) => d.status === 'Open');
    const totalCompanyWonValue = wonDeals.reduce((sum, d) => sum + toBase(d), 0);
    const totalCompanyOpenValue = openDeals.reduce((sum, d) => sum + toBase(d), 0);

    const lastActivityByDealId = new Map<string, number>();
    for (const act of activities) {
      if (act.deletedAt || !act.dealId) continue;
      const ms = act.updatedAt ? new Date(act.updatedAt).getTime() : 0;
      const prev = lastActivityByDealId.get(act.dealId) || 0;
      if (ms > prev) lastActivityByDealId.set(act.dealId, ms);
    }

    const memberStatsMap = new Map<
      string,
      {
        uid: string;
        displayName: string;
        email: string;
        roleLabel: string;
        wonValue: number;
        wonCount: number;
        lostCount: number;
        newCount: number;
        activeCount: number;
        closingSoonCount: number;
        openValue: number;
        openCount: number;
        totalDealValue: number;
        sharedCount: number;
        lastActivityMs: number;
        dealsList: Deal[];
      }
    >();

    for (const m of directoryMembers) {
      memberStatsMap.set(m.uid, {
        uid: m.uid,
        displayName: m.displayName || m.email,
        email: m.email,
        roleLabel:
          m.customRoleName || (m.systemRole === 'company_admin' ? 'Company Admin' : 'Company Staff'),
        wonValue: 0,
        wonCount: 0,
        lostCount: 0,
        newCount: 0,
        activeCount: 0,
        closingSoonCount: 0,
        openValue: 0,
        openCount: 0,
        totalDealValue: 0,
        sharedCount: 0,
        lastActivityMs: 0,
        dealsList: [],
      });
    }

    for (const d of deals) {
      const ownerKey = d.ownerId || workspace?.ownerId || 'local';
      const existing = memberStatsMap.get(ownerKey) || {
        uid: ownerKey,
        displayName: d.ownerName || ownerKey,
        email: '',
        roleLabel: ownerKey === (workspace?.ownerId || 'local') ? 'Company Admin' : 'Team Member',
        wonValue: 0,
        wonCount: 0,
        lostCount: 0,
        newCount: 0,
        activeCount: 0,
        closingSoonCount: 0,
        openValue: 0,
        openCount: 0,
        totalDealValue: 0,
        sharedCount: 0,
        lastActivityMs: 0,
        dealsList: [],
      };
      const baseVal = toBase(d);
      existing.totalDealValue += baseVal;
      existing.dealsList.push(d);

      const dealActMs = Math.max(
        lastActivityByDealId.get(d.id) || 0,
        d.updatedAt ? new Date(d.updatedAt).getTime() : 0
      );
      if (dealActMs > existing.lastActivityMs) {
        existing.lastActivityMs = dealActMs;
      }

      if (d.status === 'Won') {
        existing.wonValue += baseVal;
        existing.wonCount += 1;
      } else if (d.status === 'Lost') {
        existing.lostCount += 1;
      } else if (d.status === 'Open') {
        existing.openValue += baseVal;
        existing.openCount += 1;
        const firstStage = firstStageByPipeline.get(d.pipelineId);
        if (firstStage && d.stage === firstStage) {
          existing.newCount += 1;
        } else {
          existing.activeCount += 1;
        }
        if (
          d.expectedCloseDate &&
          d.expectedCloseDate >= todayStartIso &&
          d.expectedCloseDate <= sevenDaysAheadIso
        ) {
          existing.closingSoonCount += 1;
        }
      }
      memberStatsMap.set(ownerKey, existing);

      for (const collabUid of d.sharedWithUids || []) {
        if (collabUid && collabUid !== ownerKey) {
          const collabRow = memberStatsMap.get(collabUid);
          if (collabRow) collabRow.sharedCount += 1;
        }
      }
    }

    const memberRows = Array.from(memberStatsMap.values()).sort(
      (a, b) => b.wonValue - a.wonValue || b.openValue - a.openValue
    );

    return {
      totalCompanyWonValue,
      totalCompanyWonCount: wonDeals.length,
      totalCompanyOpenValue,
      totalCompanyOpenCount: openDeals.length,
      memberRows,
    };
  }, [deals, activities, directoryMembers, workspace?.baseCurrency, workspace?.currency, workspace?.ownerId, workspace?.pipelines, currency]);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    setBannerError(null);
    try {
      await actions.refreshTeamHub();
      notify('Team Hub synced with workspace coordination service.');
    } catch (err) {
      fail(err, 'Unable to refresh Team Hub.');
    } finally {
      setRefreshing(false);
    }
  };

  const guardLockWrite = () => {
    if (isPlanLocked) {
      onOpenUpgradeModal?.();
      return true;
    }
    return false;
  };

  const handleCreateInvite = async (e: React.FormEvent, sendEmailAfterCreate = false) => {
    e.preventDefault();
    if (guardLockWrite()) return;
    if (!inviteEmail.trim()) return;
    const cleanTargetEmail = inviteEmail.trim();
    setInviteBusy(true);
    try {
      const inv = await actions.createStaffInvite(cleanTargetEmail);
      setInviteEmail('');
      if (sendEmailAfterCreate && selectedInviteSenderId) {
        const sendResult = await actions.sendStaffInviteEmail({
          inviteId: inv.id,
          senderId: selectedInviteSenderId,
          recipientEmail: cleanTargetEmail,
        });
        if (sendResult.ok) {
          notify(`Created invite ${inv.code} and emailed joining instructions to ${cleanTargetEmail}.`);
        } else {
          fail(
            new Error(
              sendResult.error ||
                'Email delivery failed, but the invite code remains valid and copyable below.'
            ),
            'Invite created, email failed.'
          );
        }
      } else {
        notify(`Created invite ${inv.code} for ${inv.email}.`);
      }
    } catch (err) {
      fail(err, 'Unable to create invitation.');
    } finally {
      setInviteBusy(false);
    }
  };

  const handleSendInviteEmail = async (inv: StaffInvite, resend = false) => {
    if (guardLockWrite()) return;
    const recipient = (inviteRecipientOverrides[inv.id] ?? inv.email).trim();
    if (!recipient) {
      fail(new Error('Enter a recipient email address first.'), 'Recipient email required.');
      return;
    }
    if (!selectedInviteSenderId) {
      fail(
        new Error('Connect an email sender account in Settings → Veylo AI & Integrations first.'),
        'No connected sender selected.'
      );
      return;
    }
    if (inv.emailDeliveryStatus === 'sent' && !resend) {
      setConfirmResendInviteId(inv.id);
      return;
    }
    setConfirmResendInviteId(null);
    setSendingInviteId(inv.id);
    try {
      const result = await actions.sendStaffInviteEmail({
        inviteId: inv.id,
        senderId: selectedInviteSenderId,
        recipientEmail: recipient,
        resend,
      });
      if (result.ok) {
        notify(`Invitation email sent to ${recipient}. Invite code ${inv.code} is active.`);
      } else {
        fail(
          new Error(
            `${result.error || 'Email delivery failed.'} Invite code ${inv.code} remains valid and ready to copy.`
          ),
          'Invite email failed.'
        );
      }
    } catch (err) {
      fail(err, 'Unable to send invitation email.');
    } finally {
      setSendingInviteId(null);
    }
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      window.setTimeout(() => setCopiedCode(null), 2000);
    } catch {
      notify(`Invite code: ${code}`);
    }
  };

  const handleSaveCustomRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardLockWrite()) return;
    if (!roleName.trim()) {
      fail(new Error('Enter a role name first.'), 'Role name required.');
      return;
    }
    setSavingRole(true);
    try {
      const created = await actions.createCustomRole({
        ...(editingRoleId ? { id: editingRoleId } : {}),
        name: roleName.trim(),
        description: roleDescription.trim(),
        permissions: normalizeCustomRolePermissions(rolePermissions).permissions,
      });
      setEditingRoleId(null);
      setRoleName('');
      setRoleDescription('');
      setEditingRemovedLegacy([]);
      notify(`Saved custom role "${created.name}".`);
    } catch (err) {
      fail(err, 'Unable to save custom role.');
    } finally {
      setSavingRole(false);
    }
  };

  const toggleRolePermission = (perm: CustomRolePermissionKey) => {
    if (!isCompanyAdmin && !resolvedEffectivePermissions.permissions.includes(perm)) {
      return;
    }
    setRolePermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
  };

  const toggleGroupPermissions = (groupId: CustomRolePermissionGroupId, selectAll: boolean) => {
    const group = CUSTOM_ROLE_PERMISSION_GROUPS.find((g) => g.id === groupId);
    if (!group) return;
    const groupKeys = group.permissions.map((p) => p.key);
    const grantableGroupKeys = isCompanyAdmin
      ? groupKeys
      : groupKeys.filter((k) => resolvedEffectivePermissions.permissions.includes(k));
    const groupKeySet = new Set<CustomRolePermissionKey>(groupKeys);
    setRolePermissions((prev) => {
      const others = prev.filter((p) => !groupKeySet.has(p));
      return selectAll ? [...others, ...grantableGroupKeys] : others;
    });
  };

  const handleCreateShare = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardLockWrite()) return;
    const chosenId = shareEntityId || entityOptions.share[0]?.id;
    const targetEntity = entityOptions.share.find((o) => o.id === chosenId);
    if (!targetEntity) {
      fail(new Error(`No ${shareEntityType} records available to share.`), 'Select a record to share.');
      return;
    }
    const recipients =
      shareScope === 'all'
        ? undefined
        : shareRecipientUids.length > 0
          ? shareRecipientUids
          : activeTeammatePool[0]?.uid
            ? [activeTeammatePool[0].uid]
            : [];

    setSharingBusy(true);
    try {
      const created = await actions.createTeamShare({
        entityType: shareEntityType,
        entityId: targetEntity.id,
        entityLabel: targetEntity.label,
        scope: shareScope,
        permission: sharePermission,
        recipientUids: recipients,
        shareFields: isSimple ? undefined : shareFields,
        recordPayload: targetEntity.payload,
      });
      notify(
        `Granted ${sharePermission === 'view' ? 'View only' : 'Can edit'} access request (${created.length} recipient${created.length === 1 ? '' : 's'}). Ownership unchanged.`
      );
    } catch (err) {
      fail(err, 'Unable to share record.');
    } finally {
      setSharingBusy(false);
    }
  };

  const handleShareAction = async (
    shareId: string,
    action: 'preview' | 'accept' | 'reject' | 'revoke' | 'update_permission',
    permissionOverride?: 'view' | 'edit'
  ) => {
    if (action !== 'preview' && guardLockWrite()) return;
    try {
      const res = await actions.actOnTeamShare(shareId, action, permissionOverride);
      if (action === 'preview') {
        setPreviewedShare(res);
      } else if (action === 'update_permission') {
        notify(
          `Updated access to ${permissionOverride === 'view' ? 'View only' : 'Can edit'}. Ownership unchanged.`
        );
      } else {
        setPreviewedShare(null);
        notify(
          action === 'accept'
            ? 'Access accepted. Record is now visible in your Contacts & Leads.'
            : action === 'revoke'
              ? 'Access revoked. Record ownership was not changed.'
              : 'Access request declined.'
        );
      }
    } catch (err) {
      fail(err, `Unable to ${action} share.`);
    }
  };

  const handleAssignLead = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardLockWrite()) return;
    const chosenId = assignLeadId || contacts[0]?.id;
    const lead = contacts.find((c) => c.id === chosenId);
    if (!lead) {
      fail(new Error('Create or select a contact/lead first.'), 'No lead selected.');
      return;
    }
    setAssignBusy(true);
    try {
      const targetUid = assignTargetUid || activeTeammatePool[0]?.uid;
      const result = await actions.assignTeamLead({
        leadId: lead.id,
        leadName: `${lead.firstName} ${lead.lastName}`.trim() || lead.email || 'Lead',
        leadEmail: lead.email || 'lead@example.com',
        source: lead.source || 'CRM Contact',
        mode: assignMode,
        ...(assignMode !== 'round_robin' && targetUid ? { assigneeUid: targetUid } : {}),
      });
      notify(`Lead "${result.leadName}" assigned to ${result.assignedToEmail} (${result.mode}).`);
    } catch (err) {
      fail(err, 'Unable to assign lead.');
    } finally {
      setAssignBusy(false);
    }
  };

  const handleInitiateTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardLockWrite()) return;
    const chosenId = transferEntityId || entityOptions.transfer[0]?.id;
    const targetEntity = entityOptions.transfer.find((o) => o.id === chosenId);
    if (!targetEntity) {
      fail(new Error(`No ${transferEntityType} records available to transfer.`), 'Select a record.');
      return;
    }
    const newOwnerUid = transferTargetUid || transferTargetOptions[0]?.uid;
    if (!newOwnerUid) {
      fail(new Error('Select a destination team member.'), 'Destination member required.');
      return;
    }
    setTransferBusyId('create');
    try {
      const created = await actions.initiateOwnershipTransfer({
        entityType: transferEntityType,
        entityId: targetEntity.id,
        entityLabel: targetEntity.label,
        newOwnerUid,
        recordPayload: targetEntity.payload,
      });
      notify(`Staged ownership transfer ${created.id} awaiting destination SHA-256 verification.`);
    } catch (err) {
      fail(err, 'Unable to initiate ownership transfer.');
    } finally {
      setTransferBusyId(null);
    }
  };

  const handlePullAndVerifyTransfer = async (transferId: string) => {
    setTransferBusyId(transferId);
    try {
      const res = await actions.pullAndVerifyTransfer(transferId);
      setPulledTransferPreview(res);
      notify(`Pulled staged payload for ${res.transfer.entityLabel} · SHA-256 verified.`);
    } catch (err) {
      fail(err, 'Unable to pull staged transfer payload.');
    } finally {
      setTransferBusyId(null);
    }
  };

  const handleCommitTransfer = async (
    transferId: string,
    sha256: string,
    simulateFailureReason?: string
  ) => {
    if (guardLockWrite()) return;
    setTransferBusyId(transferId);
    try {
      const updated = await actions.commitOwnershipTransfer(
        transferId,
        sha256,
        simulateFailureReason,
        {
          operationId: pulledTransferPreview?.transfer.operationId,
          recordPayload: pulledTransferPreview?.payload,
        }
      );
      setPulledTransferPreview(null);
      if (updated.status === 'completed') {
        notify(
          `Ownership transfer complete for "${updated.entityLabel}". Previous owner keeps View only access.`
        );
      } else {
        fail(
          new Error(updated.failureReason || 'Transfer could not be completed; record kept intact.'),
          'Transfer failed.'
        );
      }
    } catch (err) {
      fail(err, 'Unable to commit transfer.');
    } finally {
      setTransferBusyId(null);
    }
  };

  const handleCancelTransfer = async (transferId: string) => {
    if (guardLockWrite()) return;
    setTransferBusyId(transferId);
    try {
      await actions.cancelOwnershipTransfer(transferId);
      setPulledTransferPreview(null);
      notify('Ownership transfer cancelled and staged payload purged.');
    } catch (err) {
      fail(err, 'Unable to cancel transfer.');
    } finally {
      setTransferBusyId(null);
    }
  };

  const activeTabMeta = SECTION_TABS.find((t) => t.id === displayedSection) || SECTION_TABS[0];

  return (
    <div data-testid="team-hub-view" className="space-y-5">
      {/* Canonical Flush Sticky Header + Equal-Width Team Hub Tabs */}
      <SectionHeader
        icon={activeTabMeta.icon}
        title={activeTabMeta.label}
        subtitle="Manage team seats, flexible company roles, pending share & transfer collaborations, and Closed-Won revenue across members."
        flush
        flushTop
        sticky
        titleMeta={
          unreadNotificationsCount > 0 ? (
            <button
              type="button"
              onClick={() => onSelectSection('team-overview')}
              className="px-1.5 py-0.5 text-[10px] font-medium rounded-sm bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Bell className="w-3 h-3" />
              <span>{unreadNotificationsCount} unread</span>
            </button>
          ) : undefined
        }
        rightContent={
          <>
            {isAuthenticated && !isDemoMode && (
              <button
                type="button"
                disabled={refreshing}
                data-testid="team-hub-refresh-btn"
                onClick={() => void handleRefreshAll()}
                className="studio-press h-8 px-2.5 text-[11px] font-medium bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-100 dark:hover:bg-[#1E293B] text-slate-800 dark:text-slate-100 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
            {onNavigateBilling && (
              <button
                type="button"
                onClick={onNavigateBilling}
                data-testid="team-hub-seat-capacity-btn"
                title={`Purchased: ${seats.purchasedSeats} · Used: ${seats.usedSeats} · Pending invites: ${seats.pendingInvitesCount} · Available: ${seats.availableSeats}`}
                className="studio-press h-8 px-3 text-[11px] font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded-md whitespace-nowrap shrink-0 tabular-nums cursor-pointer"
              >
                Seats: {seats.usedSeats}/{seats.purchasedSeats} ({seats.availableSeats} free)
              </button>
            )}
          </>
        }
      >
        <div
          role="tablist"
          aria-label="Team Hub Sections"
          className="flex items-stretch overflow-x-auto lg:overflow-visible md:flex-wrap xl:flex-nowrap no-scrollbar border-t border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623]"
        >
          {SECTION_TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = displayedSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`team-hub-tab-${tab.id}`}
                onClick={() => {
                  if (tab.id === 'team-ai' || tab.id === 'team-departure') {
                    setLocalSubTab(tab.id);
                  } else {
                    setLocalSubTab(null);
                    onSelectSection(tab.id);
                  }
                }}
                className={`min-h-[44px] flex-none xl:flex-1 px-2.5 xl:px-2 py-2 text-xs font-medium inline-flex items-center justify-center text-center gap-1.5 border-b-2 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  selected
                    ? 'border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-400 bg-blue-50/40 dark:bg-[#161F30] font-semibold'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#161F30]/60'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{isSimple ? tab.shortLabel : tab.completeLabel}</span>
              </button>
            );
          })}
        </div>
      </SectionHeader>

      {isAuthenticated && !isDemoMode && workspace?.storageProvider === 'local-folder' && (
        <div
          role="status"
          data-testid="team-hub-local-only-notice"
          className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-900 dark:text-amber-200 flex items-center justify-between gap-2"
        >
          <span>
            <strong>Single-Device Storage Active (Local Folder):</strong> Custom roles, Team Hub history, and shared CRM files stay strictly inside this browser&apos;s local folder handle. Connect Google Drive to enable server-brokered team sync across devices.
          </span>
        </div>
      )}

      {isAuthenticated &&
        !isDemoMode &&
        (!workspace?.storageProvider || workspace.storageProvider === 'none') && (
          <div
            role="status"
            data-testid="team-hub-byos-disconnected-notice"
            className="p-3 bg-slate-50 dark:bg-slate-900/60 border border-light-outline-variant dark:border-dark-outline-variant rounded-lg text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center justify-between gap-2"
          >
            <span>
              <strong>Primary Storage Active (PostgreSQL):</strong> Team seats, custom roles, lead assignments, and CRM records are saved directly to your PostgreSQL workspace database. Optional Stage 2 BYOS cloud archive is currently disconnected.
            </span>
          </div>
        )}

      {bannerError && (
        <div
          role="alert"
          data-testid="team-hub-error"
          className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-2"
        >
          <span>{bannerError}</span>
          <button type="button" onClick={() => setBannerError(null)} className="font-semibold underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {bannerNotice && (
        <div
          role="status"
          data-testid="team-hub-notice"
          className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2"
        >
          <span>{bannerNotice}</span>
          <button type="button" onClick={() => setBannerNotice(null)} className="font-semibold underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {displayedSection === 'team-ai' && (
        <div data-testid="team-section-ai">
          <TeamAiAllocationPanel
            workspaceId={workspace?.id || 'local'}
            isAdmin={isCompanyAdmin}
            currentUid={currentUserUid}
            workspaceMembers={workspaceMembers}
            refreshTrigger={aiWalletRefreshTick}
            onAccessUpdated={() => setAiWalletRefreshTick((t) => t + 1)}
          />
        </div>
      )}

      {displayedSection === 'team-departure' && (
        <div data-testid="team-section-departure">
          <TeamDepartureWizard
            workspaceId={workspace?.id || 'local'}
            isAdmin={isCompanyAdmin}
            currentUid={currentUserUid}
            workspaceMembers={workspaceMembers}
            contacts={contacts}
            companies={companies}
            deals={deals}
            activities={activities}
            quotes={quotes}
            fileLinks={fileLinks}
            byosConnected={byosConnected || Boolean(workspace?.storageConnected)}
            actions={actions}
          />
        </div>
      )}

      {/* =====================================================================
          1. TEAM OVERVIEW
         ===================================================================== */}
      {displayedSection === 'team-overview' && (
        <div data-testid="team-section-overview" className="space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Workspace Seats
              </p>
              <p
                data-testid="team-overview-seats-primary"
                className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1"
              >
                {seats.usedSeats} / {seats.purchasedSeats}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1 tabular-nums">
                Purchased: {seats.purchasedSeats} · Used: {seats.usedSeats} · Available: {seats.availableSeats}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Pending Invitations &amp; Shares
              </p>
              <p
                data-testid="team-overview-pending-primary"
                className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1"
              >
                {seats.pendingInvitesCount +
                  teamShares.filter((s) => s.status === 'pending').length}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1 tabular-nums">
                {seats.pendingInvitesCount} pending invite{seats.pendingInvitesCount === 1 ? '' : 's'} ·{' '}
                {teamShares.filter((s) => s.status === 'pending').length} share{teamShares.filter((s) => s.status === 'pending').length === 1 ? '' : 's'}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Closed-Won Company Revenue
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 mt-1">
                {canViewCompanyRevenue
                  ? formatCurrency(companyRevenueSummary.totalCompanyWonValue, currency)
                  : 'Restricted'}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {canViewCompanyRevenue
                  ? `${companyRevenueSummary.totalCompanyWonCount} closed-won deal${companyRevenueSummary.totalCompanyWonCount === 1 ? '' : 's'}`
                  : 'Requires View Company Revenue permission'}
              </p>
            </div>
          </div>

          {/* Shared & Transferred Leads & Deals Visibility */}
          <div
            data-testid="team-overview-shared-records"
            className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Share2 className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>Shared &amp; Transferred Leads &amp; Deals</span>
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Shared leads/deals grant co-access upon recipient acceptance; transfers reassign record ownership once accepted and verified.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onSelectSection('team-collaboration')}
                className="h-8 px-3 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Share2 className="w-3.5 h-3.5" />
                <span>Share or Transfer</span>
              </button>
            </div>

            {teamShares.length === 0 && ownershipTransfers.length === 0 ? (
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                No shared or transferred leads or deals yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-light-outline-variant dark:border-dark-outline-variant text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      <th className="py-2 pr-3 font-medium">Lead / Deal</th>
                      <th className="py-2 pr-3 font-medium">Type</th>
                      <th className="py-2 pr-3 font-medium">From → To</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                    {teamShares.map((s) => {
                      const fromLabel = memberNameByUid.get(s.senderUid)?.displayName || s.senderEmail;
                      const toLabel = memberNameByUid.get(s.recipientUid)?.displayName || s.recipientEmail;
                      return (
                        <tr key={`ov-share-${s.id}`} data-testid={`overview-share-row-${s.id}`}>
                          <td className="py-2.5 pr-3">
                            <p className="font-semibold text-light-on-surface dark:text-dark-on-surface truncate max-w-[220px]">
                              {s.entityLabel}
                            </p>
                            <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant capitalize">
                              {s.entityType}
                            </p>
                          </td>
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <span className="px-2 py-0.5 text-[10px] font-medium rounded bg-blue-50 dark:bg-blue-950/50 text-blue-800 dark:text-blue-200 border border-blue-200 dark:border-blue-800">
                              Share (Co-access)
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            <span className="text-light-on-surface dark:text-dark-on-surface font-medium">{fromLabel}</span>
                            {' → '}
                            <span className="text-light-on-surface dark:text-dark-on-surface font-medium">{toLabel}</span>
                          </td>
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 text-[10px] font-medium rounded border ${
                                s.status === 'accepted'
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
                                  : s.status === 'pending'
                                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800'
                                    : 'bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant'
                              }`}
                            >
                              {s.status === 'accepted'
                                ? 'Active Collaboration'
                                : s.status === 'pending'
                                  ? 'Pending Acceptance'
                                  : s.status === 'rejected'
                                    ? 'Declined'
                                    : 'Revoked'}
                            </span>
                          </td>
                          <td className="py-2.5 text-right whitespace-nowrap">
                            {s.status === 'pending' ? (
                              isDemoMode || currentUserUid === s.recipientUid ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={!canAcceptAssignments}
                                    title={
                                      !canAcceptAssignments
                                        ? 'Your custom role does not include "Accept Shared Records & Leads".'
                                        : undefined
                                    }
                                    onClick={() => void handleShareAction(s.id, 'accept')}
                                    className="h-7 px-2.5 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded cursor-pointer"
                                  >
                                    Accept
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleShareAction(s.id, 'reject')}
                                    className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                                  >
                                    Decline
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-1.5">
                                  <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                                    Pending acceptance by {toLabel}
                                  </span>
                                  {currentUserUid === s.senderUid && (
                                    <button
                                      type="button"
                                      onClick={() => void handleShareAction(s.id, 'revoke')}
                                      className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                                    >
                                      Cancel Request
                                    </button>
                                  )}
                                </div>
                              )
                            ) : (
                              <button
                                type="button"
                                onClick={() => onSelectSection('team-collaboration')}
                                className="text-[11px] font-medium text-light-primary dark:text-dark-primary hover:underline cursor-pointer"
                              >
                                Details
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {ownershipTransfers.map((tx) => {
                      const fromLabel =
                        memberNameByUid.get(tx.previousOwnerUid)?.displayName || tx.previousOwnerUid;
                      const toLabel =
                        memberNameByUid.get(tx.newOwnerUid)?.displayName || tx.newOwnerEmail;
                      return (
                        <tr key={`ov-tx-${tx.id}`} data-testid={`overview-transfer-row-${tx.id}`}>
                          <td className="py-2.5 pr-3">
                            <p className="font-semibold text-light-on-surface dark:text-dark-on-surface truncate max-w-[220px]">
                              {tx.entityLabel}
                            </p>
                            <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant capitalize">
                              {tx.entityType}
                            </p>
                          </td>
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <span className="px-2 py-0.5 text-[10px] font-medium rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-800 dark:text-indigo-200 border border-indigo-200 dark:border-indigo-800">
                              Ownership Transfer
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            <span className="text-light-on-surface dark:text-dark-on-surface font-medium">{fromLabel}</span>
                            {' → '}
                            <span className="text-light-on-surface dark:text-dark-on-surface font-medium">{toLabel}</span>
                          </td>
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 text-[10px] font-medium rounded border ${
                                tx.status === 'completed'
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
                                  : tx.status === 'awaiting_destination_ack' ||
                                      tx.status === 'destination_verified'
                                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border-amber-200 dark:border-amber-800'
                                    : 'bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant'
                              }`}
                            >
                              {tx.status === 'completed'
                                ? 'Transferred'
                                : tx.status === 'awaiting_destination_ack'
                                  ? 'Pending Acceptance'
                                  : tx.status === 'destination_verified'
                                    ? 'Verified'
                                    : tx.status === 'cancelled'
                                      ? 'Declined / Cancelled'
                                      : 'Failed'}
                            </span>
                          </td>
                          <td className="py-2.5 text-right whitespace-nowrap">
                            {tx.status === 'awaiting_destination_ack' ? (
                              isDemoMode || currentUserUid === tx.newOwnerUid ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={transferBusyId === tx.id || !canAcceptAssignments}
                                    title={
                                      !canAcceptAssignments
                                        ? 'Your custom role does not include "Accept Shared Records & Leads".'
                                        : undefined
                                    }
                                    onClick={() => void handleCommitTransfer(tx.id, tx.stagedSha256)}
                                    className="h-7 px-2.5 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded cursor-pointer"
                                  >
                                    Accept Transfer
                                  </button>
                                  <button
                                    type="button"
                                    disabled={transferBusyId === tx.id}
                                    onClick={() => void handleCancelTransfer(tx.id)}
                                    className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                                  >
                                    Decline
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-1.5">
                                  <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                                    Pending acceptance by {toLabel}
                                  </span>
                                  {currentUserUid === tx.previousOwnerUid && (
                                    <button
                                      type="button"
                                      disabled={transferBusyId === tx.id}
                                      onClick={() => void handleCancelTransfer(tx.id)}
                                      className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                                    >
                                      Cancel Request
                                    </button>
                                  )}
                                </div>
                              )
                            ) : (
                              <button
                                type="button"
                                onClick={() => onSelectSection('team-collaboration')}
                                className="text-[11px] font-medium text-light-primary dark:text-dark-primary hover:underline cursor-pointer"
                              >
                                Details
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4">
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Bell className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>Recent Team Notifications</span>
                </h3>
                {teamNotifications.length > 0 && (
                  <button
                    type="button"
                    onClick={() => actions.markTeamNotificationsRead()}
                    className="text-xs font-medium text-light-primary dark:text-dark-primary hover:underline cursor-pointer"
                  >
                    Mark all read
                  </button>
                )}
              </div>
              {teamNotifications.length === 0 ? (
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  No new team notifications. Shares, lead assignments, and transfer acknowledgements appear here.
                </p>
              ) : (
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {teamNotifications.slice(0, isSimple ? 3 : 6).map((n) => (
                    <div
                      key={n.id}
                      className={`p-2.5 rounded-lg border text-xs flex items-start justify-between gap-2 ${
                        n.read
                          ? 'bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 border-light-outline-variant dark:border-dark-outline-variant'
                          : 'bg-light-primary-container/30 dark:bg-dark-primary-container/30 border-light-primary/30 dark:border-dark-primary/30'
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                          {n.title}
                        </p>
                        <p className="text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                          {n.message}
                        </p>
                      </div>
                      {!n.read && (
                        <button
                          type="button"
                          onClick={() => actions.markTeamNotificationsRead(n.id)}
                          className="text-[11px] font-medium text-light-primary dark:text-dark-primary shrink-0 cursor-pointer"
                        >
                          Read
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          2. MEMBERS & INVITATIONS
         ===================================================================== */}
      {displayedSection === 'team-members' && (
        <div data-testid="team-section-members" className="space-y-5">
          {/* Authoritative Seat Pool Card */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                  Authoritative Workspace Seat Pool
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5 tabular-nums">
                  {billingSummary.planName} · 1 Company Owner + {seats.totalAllowedStaff} staff seats. Pending invitations reserve seats until accepted, expired, or revoked.
                </p>
              </div>
              {onNavigateBilling && (
                <button
                  type="button"
                  onClick={onNavigateBilling}
                  className="h-8 px-3 text-xs font-semibold bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md cursor-pointer shrink-0 whitespace-nowrap"
                >
                  Manage Plan &amp; Extra Seats
                </button>
              )}
            </div>

            <div
              data-testid="team-members-seat-summary"
              className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-1"
            >
              <div className="rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/40 px-3 py-2.5">
                <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Purchased seats
                </p>
                <p data-testid="team-seat-purchased" className="text-lg font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-0.5">
                  {seats.purchasedSeats}
                </p>
              </div>
              <div className="rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/40 px-3 py-2.5">
                <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Used seats
                </p>
                <p data-testid="team-seat-used" className="text-lg font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-0.5">
                  {seats.usedSeats}
                </p>
              </div>
              <div className="rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/40 px-3 py-2.5">
                <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Available seats
                </p>
                <p data-testid="team-seat-available" className="text-lg font-semibold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 mt-0.5">
                  {seats.availableSeats}
                </p>
              </div>
              <div className="rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/40 px-3 py-2.5">
                <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Pending invitations
                </p>
                <p data-testid="team-seat-pending" className="text-lg font-semibold font-mono tabular-nums text-amber-700 dark:text-amber-400 mt-0.5">
                  {seats.pendingInvitesCount}
                </p>
              </div>
            </div>

            {canInviteMembers ? (
              <div className="space-y-2.5">
                <form onSubmit={(e) => void handleCreateInvite(e, false)} className="flex flex-col sm:flex-row gap-2.5">
                  <input
                    type="email"
                    required
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    placeholder="teammate@company.com"
                    aria-label="Teammate work email"
                    data-testid="team-invite-email-input"
                    className="flex-1 h-9 px-3 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface"
                  />
                  {usableEmailSenders.length > 0 && (
                    <select
                      aria-label="Invitation email sender account"
                      data-testid="team-invite-sender-select"
                      value={selectedInviteSenderId}
                      onChange={(e) => setSelectedInviteSenderId(e.target.value)}
                      className="h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface max-w-xs"
                    >
                      {usableEmailSenders.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.label} · {s.email}
                          {s.isDefault ? ' (Default)' : ''}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="submit"
                    disabled={inviteBusy || (!isDemoMode && seats.availableSeats <= 0)}
                    data-testid="team-invite-submit-btn"
                    className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>{inviteBusy ? 'Issuing Invite...' : 'Send Staff Invite'}</span>
                  </button>
                  {usableEmailSenders.length > 0 && (
                    <button
                      type="button"
                      disabled={inviteBusy || !inviteEmail.trim() || (!isDemoMode && seats.availableSeats <= 0)}
                      data-testid="team-invite-create-and-email-btn"
                      onClick={(e) => void handleCreateInvite(e, true)}
                      className="studio-press h-9 px-3.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-50 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Create &amp; Email</span>
                    </button>
                  )}
                </form>
                {usableEmailSenders.length === 0 && !isDemoMode && (
                  <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant flex flex-wrap items-center gap-1.5">
                    <Mail className="w-3 h-3 shrink-0" />
                    <span>
                      Connect Gmail or SMTP to send staff invitations directly by email (invite codes always work for manual sharing).
                    </span>
                    {onNavigateEmailIntegrations && (
                      <button
                        type="button"
                        onClick={onNavigateEmailIntegrations}
                        className="font-semibold text-light-primary dark:text-dark-primary underline cursor-pointer"
                      >
                        Connect Sender
                      </button>
                    )}
                  </p>
                )}
              </div>
            ) : (
              <div className="p-3 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-lg text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>Requires Company Admin or Invite Team Members permission to invite members.</span>
              </div>
            )}
          </div>

          {/* Pending & Historical Invites */}
          {inviteCodes.length > 0 && (
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                Invitations ({inviteCodes.length})
              </h3>
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {inviteCodes.map((inv) => {
                  const deliveryStatus = inv.emailDeliveryStatus || 'not_sent';
                  const recipientValue = inviteRecipientOverrides[inv.id] ?? inv.email;
                  const deliveryBadgeClass =
                    deliveryStatus === 'sent'
                      ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                      : deliveryStatus === 'pending'
                        ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                        : deliveryStatus === 'failed'
                          ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                          : 'bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant';
                  const deliveryLabel =
                    deliveryStatus === 'sent'
                      ? 'Email Sent'
                      : deliveryStatus === 'pending'
                        ? 'Email Pending'
                        : deliveryStatus === 'failed'
                          ? 'Email Failed'
                          : 'Email Not Sent';

                  return (
                    <div
                      key={inv.id}
                      data-testid={`team-invite-row-${inv.id}`}
                      className="py-3 flex flex-col gap-2 text-xs"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                              {inv.email}
                            </span>
                            <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-light-surface-container dark:bg-dark-surface-container">
                              {inv.code}
                            </span>
                            <span
                              data-testid={`team-invite-delivery-badge-${inv.id}`}
                              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${deliveryBadgeClass}`}
                            >
                              {deliveryLabel}
                            </span>
                          </div>
                          <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            Invite Status: <span className="capitalize font-medium">{inv.status}</span>
                            {!isSimple &&
                              ` · Expires ${formatShortDate(
                                inv.expiresAt instanceof Date
                                  ? inv.expiresAt.toISOString()
                                  : String(inv.expiresAt)
                              )}`}
                            {deliveryStatus === 'sent' && inv.emailDeliverySenderEmail
                              ? ` · Sent via ${inv.emailDeliverySenderEmail}`
                              : ''}
                          </p>
                          {deliveryStatus === 'failed' && inv.emailDeliveryError && (
                            <p className="text-[11px] text-rose-700 dark:text-rose-300 inline-flex items-center gap-1">
                              <AlertCircle className="w-3 h-3 shrink-0" />
                              <span>
                                {inv.emailDeliveryError} (Invite code {inv.code} remains valid and copyable.)
                              </span>
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleCopyCode(inv.code)}
                            data-testid={`team-invite-copy-${inv.id}`}
                            className="h-7 px-2.5 text-[11px] font-medium border border-light-outline-variant dark:border-dark-outline-variant rounded inline-flex items-center gap-1 cursor-pointer"
                          >
                            {copiedCode === inv.code ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            <span>{copiedCode === inv.code ? 'Copied' : 'Copy Code'}</span>
                          </button>
                          {canInviteMembers && inv.status === 'pending' && usableEmailSenders.length > 0 && (
                            <button
                              type="button"
                              disabled={sendingInviteId === inv.id}
                              data-testid={`team-invite-send-email-${inv.id}`}
                              onClick={() => void handleSendInviteEmail(inv, false)}
                              className="h-7 px-2.5 text-[11px] font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Mail className="w-3 h-3" />
                              <span>
                                {sendingInviteId === inv.id
                                  ? 'Sending...'
                                  : deliveryStatus === 'sent'
                                    ? 'Resend Email'
                                    : deliveryStatus === 'failed'
                                      ? 'Retry Email'
                                      : 'Send Email Invitation'}
                              </span>
                            </button>
                          )}
                          {canInviteMembers && inv.status === 'pending' && (
                            <button
                              type="button"
                              onClick={() => void actions.revokeStaffInvite(inv.id).catch((e) => fail(e, 'Revoke failed'))}
                              className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      </div>

                      {canInviteMembers && inv.status === 'pending' && usableEmailSenders.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 pl-0 sm:pl-1">
                          <input
                            type="email"
                            value={recipientValue}
                            onChange={(e) =>
                              setInviteRecipientOverrides((prev) => ({
                                ...prev,
                                [inv.id]: e.target.value,
                              }))
                            }
                            aria-label={`Recipient email for ${inv.code}`}
                            className="h-7 px-2 text-[11px] bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded w-52"
                            placeholder="Recipient email"
                          />
                          <select
                            aria-label={`Sender account for ${inv.code}`}
                            value={selectedInviteSenderId}
                            onChange={(e) => setSelectedInviteSenderId(e.target.value)}
                            className="h-7 px-2 text-[11px] bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded max-w-[230px]"
                          >
                            {usableEmailSenders.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.label} · {s.email}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {confirmResendInviteId === inv.id && (
                        <div className="p-2 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <span className="text-amber-900 dark:text-amber-200">
                            An email was already sent for this invite ({inv.code}). Resend to {recipientValue}?
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setConfirmResendInviteId(null)}
                              className="px-2 py-0.5 rounded border border-amber-300 dark:border-amber-700 cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={sendingInviteId === inv.id}
                              onClick={() => void handleSendInviteEmail(inv, true)}
                              className="px-2.5 py-0.5 rounded bg-amber-600 text-white font-semibold cursor-pointer"
                            >
                              Confirm Resend
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Member Directory */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
              Company Directory ({directoryMembers.length})
            </h3>
            <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
              {directoryMembers.map((member) => {
                const isOwnerRow = member.uid === (workspace?.ownerId || 'local') || member.systemRole === 'company_admin';
                return (
                  <div
                    key={member.uid}
                    data-testid={`team-member-row-${member.uid}`}
                    className="py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                          {member.displayName}
                        </span>
                        <span className="px-2 py-0.5 text-[11px] font-mono rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          {member.systemRole}
                        </span>
                        {member.customRoleName && (
                          <span className="px-2 py-0.5 text-[11px] rounded bg-blue-50 dark:bg-blue-950/50 text-blue-800 dark:text-blue-200 border border-blue-200 dark:border-blue-800">
                            {member.customRoleName}
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 text-[11px] rounded capitalize ${
                            member.status === 'active'
                              ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                              : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200'
                          }`}
                        >
                          {member.status}
                        </span>
                        {isOwnerRow ? (
                          <span className="px-2 py-0.5 text-[11px] rounded bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800/60">
                            AI: Always on
                          </span>
                        ) : aiAccessByUid[member.uid] === false ? (
                          <span className="px-2 py-0.5 text-[11px] rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant border border-light-outline-variant dark:border-dark-outline-variant">
                            AI Disabled
                          </span>
                        ) : null}
                      </div>
                      <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                        {member.email}
                      </p>
                    </div>

                    {(isCompanyAdmin || canManageRoles || canSuspendMembers) && !isOwnerRow && (
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {isCompanyAdmin &&
                          (() => {
                            const aiOn = aiAccessByUid[member.uid] ?? true;
                            const aiBusy = togglingAiUid === member.uid;
                            return (
                              <button
                                type="button"
                                role="switch"
                                aria-checked={aiOn}
                                aria-label={`AI access for ${member.displayName}`}
                                data-testid={`team-member-ai-toggle-${member.uid}`}
                                disabled={
                                  aiBusy ||
                                  (!isDemoMode && aiAccessLoading && aiAccessByUid[member.uid] === undefined)
                                }
                                onClick={() => void handleToggleMemberAiAccess(member, !aiOn)}
                                title={
                                  aiOn
                                    ? 'AI Access enabled — click to disable AI features for this staff member'
                                    : 'AI Access disabled — CRM, email, calendar, and storage access remain active'
                                }
                                className={`h-8 px-2.5 text-xs font-medium rounded border inline-flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-50 ${
                                  aiOn
                                    ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                                    : 'border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant'
                                }`}
                              >
                                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                                <span>{aiBusy ? 'Saving…' : aiOn ? 'AI: On' : 'AI: Off'}</span>
                              </button>
                            );
                          })()}

                        {canManageRoles && (
                          <select
                            aria-label={`Custom role for ${member.displayName}`}
                            value={member.customRoleId || ''}
                            onChange={(e) => {
                              if (guardLockWrite()) return;
                              const val = e.target.value || null;
                              void actions
                                .updateTeamMemberAccess(member.uid, { customRoleId: val })
                                .then(() => notify(`Updated custom role for ${member.displayName}.`))
                                .catch((err) => fail(err, 'Failed to update role.'));
                            }}
                            className="h-8 px-2 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded"
                          >
                            <option value="">Standard Staff · Base Access</option>
                            {teamCustomRoles.map((r) => {
                              const exceedsCaller =
                                !isCompanyAdmin &&
                                r.permissions.some(
                                  (p) => !resolvedEffectivePermissions.permissions.includes(p)
                                );
                              return (
                                <option key={r.id} value={r.id} disabled={exceedsCaller && member.customRoleId !== r.id}>
                                  {r.name} · Custom Role ({r.permissions.length}/{ALLOWED_CUSTOM_ROLE_PERMISSIONS.length} permissions)
                                  {exceedsCaller ? ' (Exceeds your permissions)' : ''}
                                </option>
                              );
                            })}
                          </select>
                        )}

                        {canSuspendMembers &&
                          (member.status === 'active' ? (
                            <button
                              type="button"
                              onClick={() => {
                                if (guardLockWrite()) return;
                                void actions
                                  .updateTeamMemberAccess(member.uid, { status: 'suspended' })
                                  .then(() => notify(`Suspended ${member.displayName}.`))
                                  .catch((err) => fail(err, 'Suspend failed.'));
                              }}
                              className="h-8 px-2.5 text-xs font-medium text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-800 rounded cursor-pointer"
                            >
                              Suspend
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                if (guardLockWrite()) return;
                                void actions
                                  .updateTeamMemberAccess(member.uid, { status: 'active' })
                                  .then(() => notify(`Reactivated ${member.displayName}.`))
                                  .catch((err) => fail(err, 'Reactivate failed.'));
                              }}
                              className="h-8 px-2.5 text-xs font-medium text-emerald-800 dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800 rounded cursor-pointer"
                            >
                              Reactivate
                            </button>
                          ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          3. ROLES & PERMISSIONS (Company Custom Role Builder — 5 Groups / 15 Permissions)
         ===================================================================== */}
      {displayedSection === 'team-roles' && (
        <div data-testid="team-section-roles" className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Custom Role Builder */}
            <div className="lg:col-span-8 studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                    <Shield className="w-4 h-4 text-light-primary dark:text-dark-primary shrink-0" />
                    <span>{editingRoleId ? 'Edit Custom Role' : 'Company Custom Role Builder'}</span>
                  </h3>
                  <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                    Choose optional permissions across 5 groups. Billing, storage, branding, and workspace ownership stay Company Admin only.
                  </p>
                </div>
                {editingRoleId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingRoleId(null);
                      setRoleName('');
                      setRoleDescription('');
                      setRolePermissions(DEFAULT_CUSTOM_ROLE_PERMISSIONS);
                      setEditingRemovedLegacy([]);
                    }}
                    className="h-7 px-2.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant rounded-md hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                  >
                    New Role
                  </button>
                )}
              </div>

              {canManageRoles ? (
                <form onSubmit={handleSaveCustomRole} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="custom-role-name-input"
                        className="block text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant mb-1"
                      >
                        Role Name
                      </label>
                      <input
                        id="custom-role-name-input"
                        type="text"
                        required
                        value={roleName}
                        onChange={(e) => setRoleName(e.target.value)}
                        placeholder="e.g. Regional Team Lead"
                        data-testid="custom-role-name-input"
                        className="w-full h-9 px-3 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface focus:outline-none focus:ring-2 focus:ring-light-primary/35 dark:focus:ring-dark-primary/40"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="custom-role-description-input"
                        className="block text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant mb-1"
                      >
                        Description
                      </label>
                      <input
                        id="custom-role-description-input"
                        type="text"
                        value={roleDescription}
                        onChange={(e) => setRoleDescription(e.target.value)}
                        placeholder="Scoped lead routing & reporting"
                        className="w-full h-9 px-3 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface focus:outline-none focus:ring-2 focus:ring-light-primary/35 dark:focus:ring-dark-primary/40"
                      />
                    </div>
                  </div>

                  {editingRemovedLegacy.length > 0 && (
                    <div
                      role="status"
                      className="rounded-lg border border-amber-300/70 dark:border-amber-800/70 bg-amber-50/80 dark:bg-amber-950/30 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200 flex items-start gap-2"
                    >
                      <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      <span>
                        Legacy permissions removed automatically without widening access:{' '}
                        <span className="font-mono">{editingRemovedLegacy.join(', ')}</span>.
                      </span>
                    </div>
                  )}

                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-light-outline-variant/60 dark:border-dark-outline-variant/60">
                      <p
                        data-testid="custom-role-selected-counter"
                        className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface tabular-nums"
                      >
                        {rolePermissions.length} of {ALLOWED_CUSTOM_ROLE_PERMISSIONS.length} selected
                      </p>
                      <div className="flex items-center gap-3 text-[11px]">
                        <button
                          type="button"
                          onClick={() =>
                            setRolePermissions(
                              isCompanyAdmin
                                ? [...ALLOWED_CUSTOM_ROLE_PERMISSIONS]
                                : [...resolvedEffectivePermissions.permissions]
                            )
                          }
                          data-testid="custom-role-select-all"
                          className="font-medium text-light-primary dark:text-dark-primary hover:underline cursor-pointer"
                        >
                          Select All
                        </button>
                        <button
                          type="button"
                          onClick={() => setRolePermissions([])}
                          data-testid="custom-role-clear-all"
                          className="font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant hover:underline cursor-pointer"
                        >
                          Clear All
                        </button>
                      </div>
                    </div>

                    <div className="space-y-3">
                      {CUSTOM_ROLE_PERMISSION_GROUPS.map((group) => {
                        const GroupIcon = CUSTOM_ROLE_GROUP_ICONS[group.id];
                        const groupKeys = group.permissions.map((p) => p.key);
                        const selectedInGroup = groupKeys.filter((k) =>
                          rolePermissions.includes(k)
                        ).length;
                        const allSelectedInGroup = selectedInGroup === group.permissions.length;

                        return (
                          <section
                            key={group.id}
                            data-testid={`role-group-${group.id}`}
                            aria-labelledby={`role-group-title-${group.id}`}
                            className="rounded-lg border border-light-outline-variant/80 dark:border-dark-outline-variant/80 bg-light-surface-container-low/40 dark:bg-dark-surface-container-low/40 p-3 space-y-2.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="w-6 h-6 rounded-md bg-light-surface-container dark:bg-dark-surface-container border border-light-outline-variant/60 dark:border-dark-outline-variant/60 flex items-center justify-center shrink-0">
                                  <GroupIcon className="w-3.5 h-3.5 text-light-primary dark:text-dark-primary" />
                                </span>
                                <h4
                                  id={`role-group-title-${group.id}`}
                                  className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface truncate"
                                >
                                  {group.title}
                                </h4>
                                <span className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums shrink-0">
                                  {selectedInGroup} of {group.permissions.length}
                                </span>
                              </div>
                              <div className="flex items-center gap-2.5 text-[11px] shrink-0">
                                <button
                                  type="button"
                                  aria-label={`Select all permissions in ${group.title}`}
                                  data-testid={`role-group-select-all-${group.id}`}
                                  disabled={allSelectedInGroup}
                                  onClick={() => toggleGroupPermissions(group.id, true)}
                                  className="font-medium text-light-primary dark:text-dark-primary hover:underline disabled:opacity-40 disabled:no-underline cursor-pointer disabled:cursor-default"
                                >
                                  Select All
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Clear all permissions in ${group.title}`}
                                  data-testid={`role-group-clear-all-${group.id}`}
                                  disabled={selectedInGroup === 0}
                                  onClick={() => toggleGroupPermissions(group.id, false)}
                                  className="font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant hover:underline disabled:opacity-40 disabled:no-underline cursor-pointer disabled:cursor-default"
                                >
                                  Clear All
                                </button>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              {group.permissions.map((perm) => {
                                const checked = rolePermissions.includes(perm.key);
                                const grantable =
                                  isCompanyAdmin ||
                                  resolvedEffectivePermissions.permissions.includes(perm.key);
                                return (
                                  <label
                                    key={perm.key}
                                    data-testid={`role-perm-${perm.key}`}
                                    title={
                                      !grantable
                                        ? 'Only permissions included in your own custom role can be delegated.'
                                        : undefined
                                    }
                                    className={`flex items-start gap-2.5 px-3 py-2.5 rounded-md border transition-colors motion-reduce:transition-none focus-within:ring-2 focus-within:ring-light-primary/35 dark:focus-within:ring-dark-primary/40 ${
                                      !grantable
                                        ? 'opacity-50 cursor-not-allowed border-light-outline-variant/60 dark:border-dark-outline-variant/60 bg-light-surface-container-low/40 dark:bg-dark-surface-container-low/40'
                                        : checked
                                          ? 'cursor-pointer border-light-primary/50 dark:border-dark-primary/55 bg-light-primary-container/20 dark:bg-dark-primary-container/20'
                                          : 'cursor-pointer border-light-outline-variant/75 dark:border-dark-outline-variant/75 bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest hover:border-light-outline dark:hover:border-dark-outline'
                                    }`}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      disabled={!grantable}
                                      onChange={() => toggleRolePermission(perm.key)}
                                      className="mt-0.5 h-3.5 w-3.5 rounded accent-light-primary dark:accent-dark-primary shrink-0 focus:outline-none disabled:cursor-not-allowed"
                                    />
                                    <span className="min-w-0 space-y-0.5">
                                      <span className="block text-xs font-medium leading-snug text-light-on-surface dark:text-dark-on-surface">
                                        {perm.label}
                                      </span>
                                      <span className="block text-[11px] leading-snug text-light-on-surface-variant dark:text-dark-on-surface-variant">
                                        {perm.description}
                                      </span>
                                    </span>
                                  </label>
                                );
                              })}
                            </div>
                          </section>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                      {rolePermissions.length} of {ALLOWED_CUSTOM_ROLE_PERMISSIONS.length} permissions enabled
                    </span>
                    <button
                      type="submit"
                      disabled={savingRole}
                      data-testid="custom-role-submit-btn"
                      className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md cursor-pointer"
                    >
                      {savingRole
                        ? 'Saving Role...'
                        : editingRoleId
                          ? 'Update Custom Role'
                          : 'Save Company Custom Role'}
                    </button>
                  </div>
                </form>
              ) : (
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Requires Company Admin or Manage Custom Roles permission to create, edit, or delete custom roles.
                </p>
              )}
            </div>

            {/* Existing Custom Roles List */}
            <div className="lg:col-span-4 studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                  Custom Roles ({teamCustomRoles.length})
                </h3>
              </div>
              {teamCustomRoles.length === 0 ? (
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  No custom roles created yet. Create your first role on the left to tailor permissions for team members.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {teamCustomRoles.map((role) => {
                    const normalized = normalizeCustomRolePermissions(role.permissions);
                    const removedLegacy = [
                      ...(role.removedLegacyPermissions || []),
                      ...normalized.removedLegacyPermissions,
                    ].filter((v, idx, arr) => arr.indexOf(v) === idx);
                    return (
                      <div
                        key={role.id}
                        data-testid={`custom-role-card-${role.id}`}
                        className="p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface truncate">
                              {role.name}
                            </p>
                            <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                              {normalized.permissions.length} of {ALLOWED_CUSTOM_ROLE_PERMISSIONS.length} selected
                            </p>
                            {role.description && (
                              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                                {role.description}
                              </p>
                            )}
                          </div>
                          {canManageRoles && (
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                aria-label={`Edit role ${role.name}`}
                                onClick={() => {
                                  setEditingRoleId(role.id);
                                  setRoleName(role.name);
                                  setRoleDescription(role.description || '');
                                  setRolePermissions(normalized.permissions);
                                  setEditingRemovedLegacy(removedLegacy);
                                }}
                                className="p-1 text-light-on-surface-variant hover:text-light-primary dark:hover:text-dark-primary cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Delete role ${role.name}`}
                                onClick={() => {
                                  if (guardLockWrite()) return;
                                  void actions
                                    .deleteCustomRole(role.id)
                                    .then(() => {
                                      if (editingRoleId === role.id) {
                                        setEditingRoleId(null);
                                        setRoleName('');
                                        setRoleDescription('');
                                        setRolePermissions(DEFAULT_CUSTOM_ROLE_PERMISSIONS);
                                        setEditingRemovedLegacy([]);
                                      }
                                      notify(`Deleted custom role "${role.name}".`);
                                    })
                                    .catch((err) => fail(err, 'Delete role failed.'));
                                }}
                                className="p-1 text-light-on-surface-variant hover:text-red-600 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                        {removedLegacy.length > 0 && (
                          <p className="text-[10px] text-amber-800 dark:text-amber-300">
                            Migrated · removed legacy: {removedLegacy.join(', ')}
                          </p>
                        )}
                        <div className="flex flex-wrap gap-1">
                          {normalized.permissions.map((p) => (
                            <span
                              key={p}
                              className="px-1.5 py-0.5 text-[10px] rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant"
                            >
                              {CUSTOM_ROLE_PERMISSION_LABELS[p]}
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          4. LEAD & DEAL COLLABORATION (Share + Assign + Recoverable Transfer)
         ===================================================================== */}
      {displayedSection === 'team-collaboration' && (
        <div data-testid="team-section-collaboration" className="space-y-5">
          {/* Panel A: Scoped Lead & Deal Sharing */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Share2 className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>Grant Access (Does Not Change Ownership)</span>
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Share a Lead, Contact, Company, or Deal with teammates as View only or Can edit. Revoking access never changes who owns the record.
                </p>
              </div>
            </div>

            {!canShareRecords && (
              <div className="p-3 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>Your custom role does not include "Share Records with Teammates".</span>
              </div>
            )}
            <form onSubmit={handleCreateShare} className="grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
              <div>
                <label className="block text-[11px] font-medium mb-1">Record Type</label>
                <select
                  value={shareEntityType}
                  onChange={(e) => {
                    setShareEntityType(e.target.value as 'deal' | 'contact' | 'company');
                    setShareEntityId('');
                  }}
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  <option value="deal">Deal</option>
                  <option value="contact">Contact / Lead</option>
                  <option value="company">Company</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Record</label>
                <select
                  value={shareEntityId || entityOptions.share[0]?.id || ''}
                  onChange={(e) => setShareEntityId(e.target.value)}
                  data-testid="share-record-select"
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  {entityOptions.share.length === 0 ? (
                    <option value="">No records found</option>
                  ) : (
                    entityOptions.share.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Recipients</label>
                <select
                  value={shareScope}
                  onChange={(e) => setShareScope(e.target.value as 'single' | 'selected' | 'all')}
                  data-testid="share-scope-select"
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  <option value="single">Single Member</option>
                  <option value="selected">Selected Members</option>
                  <option value="all">All Active Team Members</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Access Level</label>
                <select
                  value={sharePermission}
                  onChange={(e) => setSharePermission(e.target.value === 'view' ? 'view' : 'edit')}
                  data-testid="share-permission-select"
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  <option value="view">View only</option>
                  <option value="edit">Can edit</option>
                </select>
              </div>

              <button
                type="submit"
                disabled={sharingBusy || entityOptions.share.length === 0 || !canShareRecords}
                data-testid="share-submit-btn"
                className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{sharingBusy ? 'Granting...' : 'Grant Access'}</span>
              </button>
            </form>

            {shareScope !== 'all' && activeTeammatePool.length > 0 && (
              <div className="flex flex-wrap gap-2 text-xs">
                {activeTeammatePool.map((tm) => {
                  const selected =
                    shareRecipientUids.includes(tm.uid) ||
                    (shareRecipientUids.length === 0 && tm.uid === activeTeammatePool[0].uid);
                  return (
                    <label
                      key={tm.uid}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low cursor-pointer"
                    >
                      <input
                        type={shareScope === 'single' ? 'radio' : 'checkbox'}
                        name="share_recipient"
                        checked={selected}
                        onChange={() => {
                          if (shareScope === 'single') {
                            setShareRecipientUids([tm.uid]);
                          } else {
                            setShareRecipientUids((prev) =>
                              prev.includes(tm.uid)
                                ? prev.filter((id) => id !== tm.uid)
                                : [...prev, tm.uid]
                            );
                          }
                        }}
                      />
                      <span>{tm.displayName}</span>
                    </label>
                  );
                })}
              </div>
            )}

            {!isSimple && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant mr-1">
                  Shared fields:
                </span>
                {SHAREABLE_FIELDS.map((field) => {
                  const active = shareFields.includes(field);
                  return (
                    <button
                      key={field}
                      type="button"
                      onClick={() =>
                        setShareFields((prev) =>
                          prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field]
                        )
                      }
                      className={`px-2 py-0.5 rounded font-mono cursor-pointer border ${
                        active
                          ? 'bg-light-primary-container dark:bg-dark-primary-container border-light-primary/40 text-light-on-primary-container dark:text-dark-on-primary-container'
                          : 'border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface-variant dark:text-dark-on-surface-variant'
                      }`}
                    >
                      {field}
                    </button>
                  );
                })}
              </div>
            )}

            {previewedShare && (
              <div
                data-testid="share-preview-card"
                className="p-3.5 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold text-blue-950 dark:text-blue-100">
                    Share Preview: {previewedShare.share.entityLabel}
                  </p>
                  <button
                    type="button"
                    onClick={() => setPreviewedShare(null)}
                    className="p-1 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <pre className="p-2 rounded bg-white dark:bg-slate-900 border border-blue-200/70 dark:border-blue-800/70 text-[11px] font-mono overflow-x-auto">
                  {JSON.stringify(previewedShare.payload || {}, null, 2)}
                </pre>
                {previewedShare.share.status === 'pending' && (() => {
                  const previewRecipientLabel =
                    memberNameByUid.get(previewedShare.share.recipientUid)?.displayName ||
                    previewedShare.share.recipientEmail;
                  const isRecipient =
                    isDemoMode || currentUserUid === previewedShare.share.recipientUid;
                  const isSender = currentUserUid === previewedShare.share.senderUid;
                  return isRecipient ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={!canAcceptAssignments}
                        title={
                          !canAcceptAssignments
                            ? 'Your custom role does not include "Accept Shared Records & Leads".'
                            : undefined
                        }
                        data-testid={`share-accept-btn-${previewedShare.share.id}`}
                        onClick={() => void handleShareAction(previewedShare.share.id, 'accept')}
                        className="h-8 px-3 bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold rounded cursor-pointer"
                      >
                        Accept into Workspace
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleShareAction(previewedShare.share.id, 'reject')}
                        className="h-8 px-3 bg-white dark:bg-slate-800 border border-light-outline-variant dark:border-dark-outline-variant rounded cursor-pointer"
                      >
                        Decline
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2.5 py-1 text-[11px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                        Pending acceptance by {previewRecipientLabel}
                      </span>
                      {isSender && (
                        <button
                          type="button"
                          onClick={() => void handleShareAction(previewedShare.share.id, 'revoke')}
                          className="h-8 px-3 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 bg-white dark:bg-slate-800 rounded cursor-pointer"
                        >
                          Cancel Request
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {teamShares.length > 0 && (
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {teamShares.map((s) => (
                  <div
                    key={s.id}
                    data-testid={`share-row-${s.id}`}
                    className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                        {s.entityLabel}{' '}
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-mono rounded bg-light-surface-container dark:bg-dark-surface-container capitalize">
                          {s.status}
                        </span>
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-medium rounded border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          {s.permission === 'view' ? 'View only' : 'Can edit'}
                        </span>
                      </p>
                      <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        To: {s.recipientEmail} · Ownership unchanged
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid={`share-preview-btn-${s.id}`}
                        onClick={() => void handleShareAction(s.id, 'preview')}
                        className="h-7 px-2.5 text-[11px] font-medium border border-light-outline-variant dark:border-dark-outline-variant rounded inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Eye className="w-3 h-3" />
                        <span>Preview</span>
                      </button>
                      {(s.status === 'pending' || s.status === 'accepted') && (() => {
                        const recipientLabel =
                          memberNameByUid.get(s.recipientUid)?.displayName || s.recipientEmail;
                        const isRecipient = isDemoMode || currentUserUid === s.recipientUid;
                        const canManageShare = isDemoMode || isCompanyAdmin || currentUserUid === s.senderUid;
                        return (
                          <>
                            {s.status === 'pending' && isRecipient && (
                              <>
                                <button
                                  type="button"
                                  disabled={!canAcceptAssignments}
                                  title={
                                    !canAcceptAssignments
                                      ? 'Your custom role does not include "Accept Shared Records & Leads".'
                                      : undefined
                                  }
                                  onClick={() => void handleShareAction(s.id, 'accept')}
                                  className="h-7 px-2.5 text-[11px] font-semibold bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded cursor-pointer"
                                >
                                  Accept
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleShareAction(s.id, 'reject')}
                                  className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                                >
                                  Decline
                                </button>
                              </>
                            )}
                            {s.status === 'pending' && !isRecipient && (
                              <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                                Pending {recipientLabel}
                              </span>
                            )}
                            {canManageShare && (
                              <>
                                <select
                                  aria-label={`Access level for ${s.recipientEmail}`}
                                  value={s.permission === 'view' ? 'view' : 'edit'}
                                  onChange={(e) =>
                                    void handleShareAction(
                                      s.id,
                                      'update_permission',
                                      e.target.value === 'view' ? 'view' : 'edit'
                                    )
                                  }
                                  className="h-7 px-1.5 text-[11px] bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded cursor-pointer"
                                >
                                  <option value="view">View only</option>
                                  <option value="edit">Can edit</option>
                                </select>
                                <button
                                  type="button"
                                  data-testid={`share-revoke-btn-${s.id}`}
                                  onClick={() => void handleShareAction(s.id, 'revoke')}
                                  className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                                >
                                  Revoke Access
                                </button>
                              </>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Panel B: Lead Assignment */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <UserCheck className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>Lead Assignment &amp; Routing</span>
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Manual, manager-selected, or owner-enabled automated round-robin lead routing.
                </p>
              </div>
              <span
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md border ${
                  teamSettings.roundRobinEnabled
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
                    : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant'
                }`}
              >
                Round-Robin: {teamSettings.roundRobinEnabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>

            {!canAssignLeads && (
              <div className="p-3 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>Your custom role does not include "Assign and Route Inbound Leads".</span>
              </div>
            )}

            <form onSubmit={handleAssignLead} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
              <div>
                <label className="block text-[11px] font-medium mb-1">Lead / Contact</label>
                <select
                  value={assignLeadId || contacts[0]?.id || ''}
                  onChange={(e) => setAssignLeadId(e.target.value)}
                  data-testid="assign-lead-select"
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  {contacts.length === 0 ? (
                    <option value="">No leads available</option>
                  ) : (
                    contacts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.firstName} {c.lastName} ({c.email || c.companyName})
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Routing Mode</label>
                <select
                  value={assignMode}
                  onChange={(e) =>
                    setAssignMode(e.target.value as 'manual' | 'manager_selected' | 'round_robin')
                  }
                  data-testid="assign-mode-select"
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  <option value="manual">Manual Assignment</option>
                  <option value="manager_selected">Manager-Selected</option>
                  <option value="round_robin" disabled={!teamSettings.roundRobinEnabled}>
                    Round-Robin {!teamSettings.roundRobinEnabled ? '(Owner must enable)' : ''}
                  </option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Assignee</label>
                <select
                  disabled={assignMode === 'round_robin'}
                  value={assignTargetUid || activeTeammatePool[0]?.uid || ''}
                  onChange={(e) => setAssignTargetUid(e.target.value)}
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md disabled:opacity-50"
                >
                  {activeTeammatePool.map((m) => (
                    <option key={m.uid} value={m.uid}>
                      {m.displayName}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                disabled={assignBusy || contacts.length === 0 || !canAssignLeads}
                data-testid="assign-lead-submit-btn"
                className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md cursor-pointer"
              >
                {assignBusy ? 'Assigning...' : 'Assign Lead'}
              </button>
            </form>

            {leadAssignments.length > 0 && (
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {leadAssignments.map((asg) => (
                  <div
                    key={asg.id}
                    data-testid={`lead-assignment-row-${asg.id}`}
                    className="py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <span className="font-medium text-light-on-surface dark:text-dark-on-surface">
                        {asg.leadName}
                      </span>{' '}
                      <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        → {asg.assignedToEmail}
                      </span>
                    </div>
                    <span className="text-[11px] font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      {asg.mode} · {formatShortDate(asg.updatedAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Panel C: Recoverable Ownership Transfers */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                <ArrowLeftRight className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                <span>Transfer Ownership (Separate from Grant Access)</span>
              </h3>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                Reassigns the record owner once accepted and saved to the recipient&apos;s storage. The previous owner always keeps View only access and full history stays intact.
              </p>
            </div>

            {!isDemoMode && !byosConnected && (
              <div
                data-testid="pending-assignments-byos-banner"
                className="p-3.5 rounded-lg bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-800/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-900 dark:text-amber-200"
              >
                <div className="space-y-0.5">
                  <p className="font-semibold">Connect your CRM storage before accepting this Lead.</p>
                  <p className="text-[11px] opacity-90">
                    Pending ownership transfers stay safely paused with the current owner until your storage is connected and verified.
                  </p>
                </div>
                {onNavigateStorage && (
                  <button
                    type="button"
                    data-testid="pending-banner-connect-storage"
                    onClick={onNavigateStorage}
                    className="h-8 px-3 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-md shrink-0 cursor-pointer"
                  >
                    Connect Storage
                  </button>
                )}
              </div>
            )}

            {!canTransferRecords && (
              <div className="p-3 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>Your custom role does not include "Transfer Record Ownership".</span>
              </div>
            )}

            <form onSubmit={handleInitiateTransfer} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
              <div>
                <label className="block text-[11px] font-medium mb-1">Record Type</label>
                <select
                  value={transferEntityType}
                  onChange={(e) => {
                    setTransferEntityType(e.target.value as 'deal' | 'contact' | 'company');
                    setTransferEntityId('');
                  }}
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  <option value="deal">Deal</option>
                  <option value="contact">Contact</option>
                  <option value="company">Company</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Record</label>
                <select
                  value={transferEntityId || entityOptions.transfer[0]?.id || ''}
                  onChange={(e) => setTransferEntityId(e.target.value)}
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  {entityOptions.transfer.length === 0 ? (
                    <option value="">No records found</option>
                  ) : (
                    entityOptions.transfer.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium mb-1">Destination Owner (Staff or Admin)</label>
                <select
                  value={transferTargetUid || transferTargetOptions[0]?.uid || ''}
                  onChange={(e) => setTransferTargetUid(e.target.value)}
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                >
                  {transferTargetOptions.map((m) => (
                    <option key={m.uid} value={m.uid}>
                      {m.displayName} ({m.systemRole === 'company_admin' ? 'Admin' : 'Staff'})
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                disabled={transferBusyId === 'create' || entityOptions.transfer.length === 0 || !canTransferRecords}
                data-testid="transfer-initiate-btn"
                className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md cursor-pointer"
              >
                {transferBusyId === 'create' ? 'Staging...' : 'Stage Transfer'}
              </button>
            </form>

            {pulledTransferPreview && (
              <div
                data-testid="transfer-verify-card"
                className="p-3.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between">
                  <p className="font-semibold text-emerald-950 dark:text-emerald-100">
                    Destination Verification Ready: {pulledTransferPreview.transfer.entityLabel}
                  </p>
                  <button type="button" onClick={() => setPulledTransferPreview(null)} className="cursor-pointer">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="font-mono text-[11px] break-all">
                  SHA-256: {pulledTransferPreview.computedSha256}
                </p>
                {(() => {
                  const txRecipientLabel =
                    memberNameByUid.get(pulledTransferPreview.transfer.newOwnerUid)?.displayName ||
                    pulledTransferPreview.transfer.newOwnerEmail;
                  const isRecipient =
                    isDemoMode || currentUserUid === pulledTransferPreview.transfer.newOwnerUid;
                  const isSender =
                    currentUserUid === pulledTransferPreview.transfer.previousOwnerUid;
                  return isRecipient ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={(!isDemoMode && !byosConnected) || !canAcceptAssignments}
                        title={
                          !canAcceptAssignments
                            ? 'Your custom role does not include "Accept Shared Records & Leads".'
                            : !isDemoMode && !byosConnected
                              ? 'Connect your CRM storage before accepting this Lead.'
                              : undefined
                        }
                        data-testid="transfer-commit-btn"
                        onClick={() =>
                          void handleCommitTransfer(
                            pulledTransferPreview.transfer.id,
                            pulledTransferPreview.computedSha256
                          )
                        }
                        className="h-8 px-3 bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold rounded cursor-pointer"
                      >
                        Save &amp; Accept Transfer
                      </button>
                      {!isSimple && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleCommitTransfer(
                              pulledTransferPreview.transfer.id,
                              pulledTransferPreview.computedSha256,
                              'Simulated destination BYOS write error'
                            )
                          }
                          className="h-8 px-3 border border-amber-300 text-amber-900 dark:text-amber-200 rounded cursor-pointer"
                        >
                          Simulate Failure (Safe Rollback)
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2.5 py-1 text-[11px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                        Pending acceptance by {txRecipientLabel}
                      </span>
                      {isSender && (
                        <button
                          type="button"
                          onClick={() => void handleCancelTransfer(pulledTransferPreview.transfer.id)}
                          className="h-8 px-3 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 bg-white dark:bg-slate-800 rounded cursor-pointer"
                        >
                          Cancel Request
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {ownershipTransfers.length > 0 && (
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {ownershipTransfers.map((tx) => (
                  <div
                    key={tx.id}
                    data-testid={`transfer-row-${tx.id}`}
                    className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                        {tx.entityLabel}{' '}
                        <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-mono rounded bg-light-surface-container dark:bg-dark-surface-container">
                          {tx.status}
                        </span>
                      </p>
                      <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        New Owner: {tx.newOwnerEmail}
                        {!isSimple && ` · Staged SHA: ${tx.stagedSha256.slice(0, 12)}…`}
                      </p>
                      {tx.failureReason && (
                        <p className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">
                          {tx.failureReason}
                        </p>
                      )}
                    </div>

                    {tx.status === 'awaiting_destination_ack' && (() => {
                      const txRecipientLabel =
                        memberNameByUid.get(tx.newOwnerUid)?.displayName || tx.newOwnerEmail;
                      const isRecipient = isDemoMode || currentUserUid === tx.newOwnerUid;
                      const isSender = currentUserUid === tx.previousOwnerUid;
                      return isRecipient ? (
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={transferBusyId === tx.id || (!isDemoMode && !byosConnected) || !canAcceptAssignments}
                            title={
                              !canAcceptAssignments
                                ? 'Your custom role does not include "Accept Shared Records & Leads".'
                                : !isDemoMode && !byosConnected
                                  ? 'Connect your CRM storage before accepting this Lead.'
                                  : undefined
                            }
                            data-testid={`transfer-pull-btn-${tx.id}`}
                            onClick={() => void handlePullAndVerifyTransfer(tx.id)}
                            className="h-7 px-2.5 text-[11px] font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 disabled:cursor-not-allowed rounded cursor-pointer"
                          >
                            Accept Transfer
                          </button>
                          {!isDemoMode && !byosConnected && onNavigateStorage && (
                            <button
                              type="button"
                              onClick={onNavigateStorage}
                              className="h-7 px-2.5 text-[11px] font-semibold bg-amber-600 hover:bg-amber-700 text-white rounded cursor-pointer"
                            >
                              Connect Storage
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={transferBusyId === tx.id}
                            onClick={() => void handleCancelTransfer(tx.id)}
                            className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                          >
                            Decline
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                            Pending acceptance by {txRecipientLabel}
                          </span>
                          {isSender && (
                            <button
                              type="button"
                              disabled={transferBusyId === tx.id}
                              onClick={() => void handleCancelTransfer(tx.id)}
                              className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                            >
                              Cancel Request
                            </button>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* =====================================================================
          5. PERFORMANCE & REVENUE (Auto-Calculated Closed-Won Across Team)
         ===================================================================== */}
      {displayedSection === 'team-performance' && (() => {
        const visiblePerformanceRows = canViewTeamPerformance
          ? companyRevenueSummary.memberRows
          : companyRevenueSummary.memberRows.filter((r) => r.uid === currentUserUid);
        return (
        <div data-testid="team-section-performance" className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Total Company Revenue (Closed-Won)
              </p>
              <p
                data-testid="performance-total-company-revenue"
                className="text-2xl font-semibold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 mt-1"
              >
                {canViewCompanyRevenue
                  ? formatCurrency(companyRevenueSummary.totalCompanyWonValue, currency)
                  : 'Restricted'}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {canViewCompanyRevenue
                  ? 'Auto-calculated across all team members'
                  : 'Requires View Company Revenue Insights permission'}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Closed-Won Deals
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {canViewCompanyRevenue ? companyRevenueSummary.totalCompanyWonCount : '—'}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {canViewCompanyRevenue ? 'Across active sales team' : 'Company totals hidden by role'}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Open Team Pipeline
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {canViewCompanyRevenue
                  ? formatCurrency(companyRevenueSummary.totalCompanyOpenValue, currency)
                  : 'Restricted'}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {canViewCompanyRevenue
                  ? `${companyRevenueSummary.totalCompanyOpenCount} active deal${companyRevenueSummary.totalCompanyOpenCount === 1 ? '' : 's'}`
                  : 'Requires View Company Revenue Insights permission'}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                {canViewTeamPerformance ? 'Contributing Team Members' : 'Visible Performance Scope'}
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {visiblePerformanceRows.length}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {canViewTeamPerformance
                  ? 'Live attribution from Closed-Won deals'
                  : 'Personal records only (View Team Performance disabled)'}
              </p>
            </div>
          </div>

          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Award className="w-4 h-4 text-emerald-600" />
                  <span>Individual Revenue Breakdown</span>
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  {canViewTeamPerformance
                    ? 'Automatically computed from Closed-Won deals owned by each Company Admin and Staff member.'
                    : 'Showing your own deals only. "View Team Performance Metrics" is required to see teammate totals.'}
                </p>
              </div>
              <span className="px-2.5 py-1 text-[11px] font-mono rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Live · Closed-Won Deal Value
              </span>
            </div>

            {visiblePerformanceRows.length === 0 ? (
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                No team members or Closed-Won deals recorded yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-light-outline-variant dark:border-dark-outline-variant text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      <th className="py-2 pr-3 font-medium">Member</th>
                      <th className="py-2 pr-3 font-medium">Role</th>
                      <th className="py-2 pr-3 font-medium text-right">New</th>
                      <th className="py-2 pr-3 font-medium text-right">Active</th>
                      <th className="py-2 pr-3 font-medium text-right">Closing ≤7d</th>
                      <th className="py-2 pr-3 font-medium text-right">Won</th>
                      <th className="py-2 pr-3 font-medium text-right">Lost</th>
                      <th className="py-2 pr-3 font-medium text-right">Total Value</th>
                      <th className="py-2 pr-3 font-medium">Last Activity</th>
                      {isCompanyAdmin && <th className="py-2 font-medium text-right">Deals</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                    {visiblePerformanceRows.map((row) => {
                      const isExpanded = selectedOversightUid === row.uid;
                      return (
                        <tr
                          key={row.uid}
                          data-testid={`performance-row-${row.uid}`}
                          className={
                            isExpanded
                              ? 'bg-light-primary-container/30 dark:bg-dark-primary-container/30'
                              : ''
                          }
                        >
                          <td className="py-3 pr-3">
                            <p className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                              {row.displayName}
                            </p>
                            {row.email && (
                              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                                {row.email}
                              </p>
                            )}
                          </td>
                          <td className="py-3 pr-3">
                            <span className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                              {row.roleLabel}
                            </span>
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-right">
                            {row.newCount}
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-right">
                            {row.activeCount}
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-right text-amber-text dark:text-amber-dark-text">
                            {row.closingSoonCount}
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-right text-emerald-700 dark:text-emerald-400">
                            {row.wonCount}
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-right text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {row.lostCount}
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-right font-semibold text-light-on-surface dark:text-dark-on-surface">
                            {formatCurrency(row.totalDealValue, currency)}
                          </td>
                          <td className="py-3 pr-3 font-mono tabular-nums text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant whitespace-nowrap">
                            {row.lastActivityMs > 0
                              ? new Date(row.lastActivityMs).toLocaleDateString()
                              : '—'}
                          </td>
                          {isCompanyAdmin && (
                            <td className="py-3 text-right">
                              <button
                                type="button"
                                data-testid={`oversight-inspect-${row.uid}`}
                                onClick={() =>
                                  setSelectedOversightUid(isExpanded ? null : row.uid)
                                }
                                className="h-7 px-2.5 text-[11px] font-medium rounded-md border border-light-outline-variant dark:border-dark-outline-variant text-light-primary dark:text-dark-primary hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer whitespace-nowrap"
                              >
                                {isExpanded ? 'Hide' : `Inspect (${row.dealsList.length})`}
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {isCompanyAdmin &&
              selectedOversightUid &&
              (() => {
                const selectedRow = companyRevenueSummary.memberRows.find(
                  (r) => r.uid === selectedOversightUid
                );
                if (!selectedRow) return null;
                return (
                  <div
                    data-testid="company-admin-deal-drilldown"
                    className="mt-4 pt-4 border-t border-light-outline-variant dark:border-dark-outline-variant space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h4 className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                          Deals Owned by {selectedRow.displayName}
                        </h4>
                        <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          Direct Company Admin oversight without impersonating staff accounts.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedOversightUid(null)}
                        className="p-1 rounded text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                        aria-label="Close staff deal drill-down"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                    {selectedRow.dealsList.length === 0 ? (
                      <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        No deals assigned to this team member yet.
                      </p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="border-b border-light-outline-variant dark:border-dark-outline-variant text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                              <th className="py-2 pr-3 font-medium">Deal</th>
                              <th className="py-2 pr-3 font-medium">Pipeline / Stage</th>
                              <th className="py-2 pr-3 font-medium">Status</th>
                              <th className="py-2 pr-3 font-medium text-right">Value</th>
                              <th className="py-2 pr-3 font-medium">History</th>
                              <th className="py-2 font-medium text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                            {selectedRow.dealsList.map((d) => {
                              const closed = isClosedDealStatus(d.status);
                              const historyCount = Array.isArray(d.outcomeHistory)
                                ? d.outcomeHistory.length
                                : 0;
                              const pipeName =
                                (workspace?.pipelines || []).find((p) => p.id === d.pipelineId)
                                  ?.name || d.pipelineId;
                              return (
                                <tr key={d.id}>
                                  <td className="py-2.5 pr-3">
                                    {onSelectRecord ? (
                                      <button
                                        type="button"
                                        onClick={() => onSelectRecord({ kind: 'deal', id: d.id })}
                                        className="font-medium text-light-primary dark:text-dark-primary hover:underline text-left cursor-pointer"
                                      >
                                        {d.title}
                                      </button>
                                    ) : (
                                      <span className="font-medium text-light-on-surface dark:text-dark-on-surface">
                                        {d.title}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2.5 pr-3 text-light-on-surface-variant dark:text-dark-on-surface-variant">
                                    {pipeName} · {d.stage}
                                  </td>
                                  <td className="py-2.5 pr-3">
                                    <span className="text-[11px] font-medium text-light-on-surface dark:text-dark-on-surface inline-flex items-center gap-1">
                                      {closed && <Lock className="w-3 h-3" />}
                                      {d.status === 'Won'
                                        ? 'Closed Won'
                                        : d.status === 'Lost'
                                          ? 'Closed Lost'
                                          : 'Open'}
                                    </span>
                                  </td>
                                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums">
                                    {formatCurrency(d.value, d.currencyCode || currency)}
                                  </td>
                                  <td className="py-2.5 pr-3 text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                                    {historyCount > 0
                                      ? `${historyCount} event${historyCount === 1 ? '' : 's'}`
                                      : d.closedAt
                                        ? `Closed ${new Date(d.closedAt).toLocaleDateString()}`
                                        : '—'}
                                  </td>
                                  <td className="py-2.5 text-right">
                                    {closed &&
                                      canReopenDeal({ uid: currentUserUid, isCompanyAdmin }, d) && (
                                        <button
                                          type="button"
                                          onClick={() => setPendingReopenDeal(d)}
                                          className="h-7 px-2.5 text-[11px] font-medium rounded-md border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary text-light-on-surface dark:text-dark-on-surface cursor-pointer whitespace-nowrap"
                                        >
                                          Reopen Deal
                                        </button>
                                      )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })()}
          </div>
        </div>
        );
      })()}

      <ReopenDealModal
        deal={pendingReopenDeal}
        targetStageLabel={
          pendingReopenDeal
            ? resolveReopenStage(pendingReopenDeal, workspace?.pipelines)?.stage ?? null
            : null
        }
        onConfirm={async () => {
          if (!pendingReopenDeal) return;
          await actions.reopenDeal(pendingReopenDeal.id);
        }}
        onClose={() => setPendingReopenDeal(null)}
      />
    </div>
  );
};
