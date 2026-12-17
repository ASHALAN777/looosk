import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Award,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  KeyRound,
  Lock,
  RefreshCw,
  Send,
  Share2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { CrmActions } from '../hooks/useCrmData';
import type { WorkspaceBillingSummary } from '../lib/billingPlans';
import { canManageTeam, UserAccessContext } from '../lib/rbac';
import {
  ALLOWED_CUSTOM_ROLE_PERMISSIONS,
  AuthoritativeSeatBreakdown,
  Company,
  CompanyCustomRole,
  Contact,
  CurrencyCode,
  CustomRolePermissionKey,
  Deal,
  FORBIDDEN_CUSTOM_ROLE_PERMISSIONS,
  InterfaceMode,
  LeadAssignmentRecord,
  MemberRevenueAttestation,
  NavSection,
  OwnershipTransferCoordination,
  ScopedShareCoordination,
  StaffInvite,
  TeamActivityItem,
  TeamMember,
  TeamMemberDirectoryEntry,
  TeamNotificationItem,
  TeamSettingsDoc,
  Workspace,
  WorkspaceMember,
} from '../types/crm';
import { formatCurrency, formatShortDate } from '../utils/formatters';

export type TeamHubSectionId =
  | 'team-overview'
  | 'team-members'
  | 'team-roles'
  | 'team-collaboration'
  | 'team-performance'
  | 'team-settings';

interface TeamHubViewProps {
  activeSection: TeamHubSectionId;
  interfaceMode: InterfaceMode;
  onSelectSection: (section: NavSection) => void;
  workspace: Workspace | null;
  accessContext: UserAccessContext;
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
  actions: CrmActions;
  currency: CurrencyCode;
  isDemoMode?: boolean;
  isAuthenticated?: boolean;
  isPlanLocked?: boolean;
  onNavigateBilling?: () => void;
  onOpenUpgradeModal?: () => void;
}

const SECTION_TABS: {
  id: TeamHubSectionId;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'team-overview', label: 'Team Overview', shortLabel: 'Overview', icon: Users },
  { id: 'team-members', label: 'Members & Invitations', shortLabel: 'Members', icon: UserPlus },
  { id: 'team-roles', label: 'Roles & Permissions', shortLabel: 'Roles', icon: Shield },
  { id: 'team-collaboration', label: 'Lead & Deal Collaboration', shortLabel: 'Collaborate', icon: Share2 },
  { id: 'team-performance', label: 'Performance & Revenue', shortLabel: 'Performance', icon: Award },
  { id: 'team-settings', label: 'Team Activity & Settings', shortLabel: 'Settings', icon: Sliders },
];

const PERMISSION_LABELS: Record<CustomRolePermissionKey, string> = {
  view_team_overview: 'View Team Overview',
  manage_leads: 'Manage Assigned Leads',
  manage_deals: 'Manage Deals & Pipeline',
  share_records: 'Create Scoped Record Shares',
  assign_leads: 'Assign / Route Leads',
  transfer_records: 'Initiate Ownership Transfers',
  view_team_performance: 'View Team Performance Metrics',
  view_team_activity: 'View Team Activity Log',
  export_reports: 'Export Team Reports',
};

const SHAREABLE_FIELDS = ['title', 'firstName', 'lastName', 'email', 'phone', 'companyName', 'value', 'stage', 'status', 'notes'];

export const TeamHubView: React.FC<TeamHubViewProps> = ({
  activeSection,
  interfaceMode,
  onSelectSection,
  workspace,
  accessContext,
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
  actions,
  currency,
  isDemoMode = false,
  isAuthenticated = false,
  isPlanLocked = false,
  onNavigateBilling,
  onOpenUpgradeModal,
}) => {
  const isSimple = interfaceMode === 'simple';
  const isCompanyAdmin = isDemoMode || canManageTeam(accessContext);

  const [refreshing, setRefreshing] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  // Members & Invites state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Custom Role builder state
  const [roleName, setRoleName] = useState('');
  const [roleDescription, setRoleDescription] = useState('');
  const [rolePermissions, setRolePermissions] = useState<CustomRolePermissionKey[]>([
    'view_team_overview',
    'manage_leads',
    'share_records',
  ]);
  const [savingRole, setSavingRole] = useState(false);

  // Collaboration: Share state
  const [shareEntityType, setShareEntityType] = useState<'deal' | 'contact' | 'company'>('deal');
  const [shareEntityId, setShareEntityId] = useState('');
  const [shareScope, setShareScope] = useState<'single' | 'selected' | 'all'>('single');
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

  // Performance attestation state
  const [attestingPerf, setAttestingPerf] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  const notify = (msg: string) => {
    setBannerError(null);
    setBannerNotice(msg);
  };
  const fail = (err: unknown, fallback: string) => {
    setBannerNotice(null);
    setBannerError(err instanceof Error ? err.message : fallback);
  };

  // Authoritative seat stats fallback
  const seats = useMemo<AuthoritativeSeatBreakdown>(() => {
    if (teamSeats) return teamSeats;
    const activeCount = workspaceMembers.filter(
      (m) => m.status === 'active' && m.uid !== workspace?.ownerId
    ).length;
    const pendingCount = inviteCodes.filter((i) => i.status === 'pending').length;
    const totalAllowed = billingSummary.totalAllowedStaff;
    return {
      purchasedSeats: Math.max(0, totalAllowed),
      baseSeats: billingSummary.baseSeats,
      extraSeats: billingSummary.extraSeats,
      totalAllowedStaff: totalAllowed,
      activeMembersCount: activeCount + 1,
      reservedPendingInvitesCount: pendingCount,
      suspendedMembersCount: workspaceMembers.filter((m) => m.status === 'suspended').length,
      availableSeats: Math.max(0, totalAllowed - activeCount - pendingCount),
      excessSeatsCount: billingSummary.excessSeatsCount,
      isPlanActive: billingSummary.isPlanActive,
    };
  }, [teamSeats, workspaceMembers, workspace?.ownerId, inviteCodes, billingSummary]);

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
          displayName: 'Elena Vance (Demo Rep)',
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
          displayName: 'Marcus Chen (Demo Rep)',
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

  // Local aggregate preview for Performance & Revenue
  const localPerformanceSnapshot = useMemo(() => {
    const wonDeals = deals.filter((d) => d.status === 'Won');
    const openDeals = deals.filter((d) => d.status === 'Open');
    return {
      closedWonValue: wonDeals.reduce((sum, d) => sum + (Number(d.value) || 0), 0),
      closedWonCount: wonDeals.length,
      openPipelineValue: openDeals.reduce((sum, d) => sum + (Number(d.value) || 0), 0),
      openDealsCount: openDeals.length,
      contactsCount: contacts.length,
    };
  }, [deals, contacts.length]);

  const totalAttestedClosedWon = useMemo(
    () => teamPerformanceAttestations.reduce((s, m) => s + m.closedWonValue, 0),
    [teamPerformanceAttestations]
  );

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

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardLockWrite()) return;
    if (!inviteEmail.trim()) return;
    setInviteBusy(true);
    try {
      const inv = await actions.createStaffInvite(inviteEmail.trim());
      setInviteEmail('');
      notify(`Created invite ${inv.code} for ${inv.email}.`);
    } catch (err) {
      fail(err, 'Unable to create invitation.');
    } finally {
      setInviteBusy(false);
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
        name: roleName.trim(),
        description: roleDescription.trim(),
        permissions: rolePermissions,
      });
      setRoleName('');
      setRoleDescription('');
      notify(`Saved custom role "${created.name}".`);
    } catch (err) {
      fail(err, 'Unable to save custom role.');
    } finally {
      setSavingRole(false);
    }
  };

  const toggleRolePermission = (perm: CustomRolePermissionKey) => {
    setRolePermissions((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm]
    );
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
        recipientUids: recipients,
        shareFields: isSimple ? undefined : shareFields,
        recordPayload: targetEntity.payload,
      });
      notify(`Staged ${created.length} scoped share${created.length === 1 ? '' : 's'} with SHA-256 verification.`);
    } catch (err) {
      fail(err, 'Unable to share record.');
    } finally {
      setSharingBusy(false);
    }
  };

  const handleShareAction = async (
    shareId: string,
    action: 'preview' | 'accept' | 'reject' | 'revoke'
  ) => {
    if (action !== 'preview' && guardLockWrite()) return;
    try {
      const res = await actions.actOnTeamShare(shareId, action);
      if (action === 'preview') {
        setPreviewedShare(res);
      } else {
        setPreviewedShare(null);
        notify(`Share ${action === 'accept' ? 'accepted & drained to your BYOS view' : action}.`);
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
    const newOwnerUid = transferTargetUid || activeTeammatePool[0]?.uid;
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
        simulateFailureReason
      );
      setPulledTransferPreview(null);
      if (updated.status === 'completed') {
        notify(`Ownership transfer "${updated.entityLabel}" verified & committed.`);
      } else {
        fail(
          new Error(updated.failureReason || 'Transfer marked failed; source record kept intact.'),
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

  const handleAttestPerformance = async () => {
    if (guardLockWrite()) return;
    setAttestingPerf(true);
    try {
      await actions.attestTeamPerformance();
      notify('Published aggregate Closed-Won metrics from your BYOS workspace.');
    } catch (err) {
      fail(err, 'Unable to publish performance attestation.');
    } finally {
      setAttestingPerf(false);
    }
  };

  const handleUpdateTeamSetting = async (patch: Partial<TeamSettingsDoc>) => {
    if (guardLockWrite()) return;
    setSavingSettings(true);
    try {
      await actions.updateTeamSettings(patch);
      notify('Team settings saved to your BYOS workspace.');
    } catch (err) {
      fail(err, 'Unable to update team settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const activeTabMeta = SECTION_TABS.find((t) => t.id === activeSection) || SECTION_TABS[0];

  return (
    <div data-testid="team-hub-view" className="space-y-5">
      {/* Header + Cross-Section Jump Bar */}
      <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-lg font-semibold text-light-on-surface dark:text-dark-on-surface font-headline tracking-[-0.02em]">
                {activeTabMeta.label}
              </h2>
              <span className="px-2 py-0.5 text-[11px] font-mono rounded-sm bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant border border-light-outline-variant dark:border-dark-outline-variant">
                {isSimple ? 'Simple View' : 'Complete View'}
              </span>
              {unreadNotificationsCount > 0 && (
                <button
                  type="button"
                  onClick={() => onSelectSection('team-settings')}
                  className="px-2 py-0.5 text-[11px] font-medium rounded-sm bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Bell className="w-3 h-3" />
                  <span>{unreadNotificationsCount} unread</span>
                </button>
              )}
            </div>
            <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
              Private BYOS workspaces per rep with strict 4-role governance, scoped collaboration, and verified revenue attribution.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isAuthenticated && !isDemoMode && (
              <button
                type="button"
                disabled={refreshing}
                data-testid="team-hub-refresh-btn"
                onClick={() => void handleRefreshAll()}
                className="studio-press h-8 px-3 text-xs font-medium bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container dark:hover:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface rounded-md inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
            {onNavigateBilling && (
              <button
                type="button"
                onClick={onNavigateBilling}
                className="studio-press h-8 px-3 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded-md cursor-pointer"
              >
                Seats: {seats.activeMembersCount}/{seats.totalAllowedStaff + 1}
              </button>
            )}
          </div>
        </div>

        {/* 6 Identical Team Hub Sections (Always available in Simple & Complete Mode) */}
        <div
          role="tablist"
          aria-label="Team Hub Sections"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          {SECTION_TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`team-hub-tab-${tab.id}`}
                onClick={() => onSelectSection(tab.id)}
                className={`h-8 px-3 text-xs font-medium rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  selected
                    ? 'bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container border border-light-primary/30 dark:border-dark-primary/40 font-semibold'
                    : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface border border-transparent'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{isSimple ? tab.shortLabel : tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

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

      {/* =====================================================================
          1. TEAM OVERVIEW
         ===================================================================== */}
      {activeSection === 'team-overview' && (
        <div data-testid="team-section-overview" className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Active Members
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {directoryMembers.filter((m) => m.status === 'active').length}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {seats.availableSeats} staff invite seat{seats.availableSeats === 1 ? '' : 's'} free
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Pending Invites &amp; Shares
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {inviteCodes.filter((i) => i.status === 'pending').length +
                  teamShares.filter((s) => s.status === 'pending').length}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {inviteCodes.filter((i) => i.status === 'pending').length} invites ·{' '}
                {teamShares.filter((s) => s.status === 'pending').length} shares awaiting preview
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Active Ownership Transfers
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {
                  ownershipTransfers.filter(
                    (t) =>
                      t.status === 'awaiting_destination_ack' || t.status === 'destination_verified'
                  ).length
                }
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                SHA-256 checksum gated
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Lead Routing Mode
              </p>
              <p className="text-lg font-semibold text-light-on-surface dark:text-dark-on-surface mt-1.5">
                {teamSettings.roundRobinEnabled ? 'Round-Robin Active' : 'Manual & Manager'}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {leadAssignments.length} recorded lead assignment{leadAssignments.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                  Private BYOS Workspace Isolation
                </h3>
              </div>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant leading-relaxed">
                Each user owns their own Bring Your Own Storage folder (Google Drive, OneDrive, Dropbox, or Local Folder). Other team members never gain bulk read access to your private BYOS records—collaboration happens strictly through scoped record shares, explicit lead assignments, or SHA-256 verified ownership transfers.
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onSelectSection('team-members')}
                  className="h-8 px-3 text-xs font-medium bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md cursor-pointer"
                >
                  Manage Members
                </button>
                <button
                  type="button"
                  onClick={() => onSelectSection('team-collaboration')}
                  className="h-8 px-3 text-xs font-medium bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded-md cursor-pointer"
                >
                  Share or Transfer Record
                </button>
              </div>
            </div>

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
      {activeSection === 'team-members' && (
        <div data-testid="team-section-members" className="space-y-5">
          {/* Authoritative Seat Pool Card */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                  Authoritative Workspace Seat Pool
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Company Owner + {seats.activeMembersCount - 1} active staff +{' '}
                  {seats.reservedPendingInvitesCount} reserved invite
                  {seats.reservedPendingInvitesCount === 1 ? '' : 's'} of {seats.totalAllowedStaff} staff seats ({billingSummary.planName}).
                </p>
              </div>
              {onNavigateBilling && (
                <button
                  type="button"
                  onClick={onNavigateBilling}
                  className="h-8 px-3 text-xs font-semibold bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md cursor-pointer shrink-0"
                >
                  Manage Plan &amp; Extra Seats
                </button>
              )}
            </div>

            {isCompanyAdmin ? (
              <form onSubmit={handleCreateInvite} className="flex flex-col sm:flex-row gap-2.5">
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
                <button
                  type="submit"
                  disabled={inviteBusy || (!isDemoMode && seats.availableSeats <= 0)}
                  data-testid="team-invite-submit-btn"
                  className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>{inviteBusy ? 'Issuing Invite...' : 'Send Staff Invite'}</span>
                </button>
              </form>
            ) : (
              <div className="p-3 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-lg text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>Only Company Admins may invite or suspend members.</span>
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
                {inviteCodes.map((inv) => (
                  <div
                    key={inv.id}
                    className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                        {inv.email}{' '}
                        <span className="ml-1.5 font-mono text-[11px] px-1.5 py-0.5 rounded bg-light-surface-container dark:bg-dark-surface-container">
                          {inv.code}
                        </span>
                      </p>
                      <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        Status: <span className="capitalize font-medium">{inv.status}</span>
                        {!isSimple &&
                          ` · Expires ${formatShortDate(
                            inv.expiresAt instanceof Date
                              ? inv.expiresAt.toISOString()
                              : String(inv.expiresAt)
                          )}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleCopyCode(inv.code)}
                        className="h-7 px-2.5 text-[11px] font-medium border border-light-outline-variant dark:border-dark-outline-variant rounded inline-flex items-center gap-1 cursor-pointer"
                      >
                        {copiedCode === inv.code ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedCode === inv.code ? 'Copied' : 'Copy Code'}</span>
                      </button>
                      {isCompanyAdmin && inv.status === 'pending' && (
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
                ))}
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
                      </div>
                      <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                        {member.email}
                      </p>
                    </div>

                    {isCompanyAdmin && !isOwnerRow && (
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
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
                          <option value="">Default Staff Scope</option>
                          {teamCustomRoles.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </select>

                        {member.status === 'active' ? (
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
                        )}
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
          3. ROLES & PERMISSIONS
         ===================================================================== */}
      {activeSection === 'team-roles' && (
        <div data-testid="team-section-roles" className="space-y-5">
          {/* Strict 4-Role Hierarchy Card */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                <span>System Role Hierarchy (Non-Overridable)</span>
              </h3>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                Veylo enforces 4 fixed system roles. Custom roles operate strictly within <code className="font-mono">company_staff</code> bounds and can never escalate to owner or platform privileges.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              {[
                {
                  role: 'master_admin',
                  scope: 'Platform Operator',
                  desc: 'Full SaaS governance, grants, and system configuration. Never creatable by tenants.',
                },
                {
                  role: 'admin_staff',
                  scope: 'Platform Support',
                  desc: 'Bounded operational support. Blocked from accessing private tenant CRM files.',
                },
                {
                  role: 'company_admin',
                  scope: 'Company Owner',
                  desc: 'Manages billing, seats, custom roles, and company-wide policies inside their company.',
                },
                {
                  role: 'company_staff',
                  scope: 'Company Rep / Staff',
                  desc: 'Owns private BYOS workspace; receives scoped custom role capabilities.',
                },
              ].map((item) => (
                <div
                  key={item.role}
                  className="p-3 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant space-y-1"
                >
                  <p className="font-mono font-semibold text-light-on-surface dark:text-dark-on-surface">
                    {item.role}
                  </p>
                  <p className="text-[11px] font-medium text-light-primary dark:text-dark-primary">
                    {item.scope}
                  </p>
                  <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant leading-relaxed">
                    {item.desc}
                  </p>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Custom Role Builder */}
            <div className="lg:col-span-7 studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                Company Custom Role Builder
              </h3>
              {isCompanyAdmin ? (
                <form onSubmit={handleSaveCustomRole} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant mb-1">
                        Role Name
                      </label>
                      <input
                        type="text"
                        required
                        value={roleName}
                        onChange={(e) => setRoleName(e.target.value)}
                        placeholder="e.g. Regional Team Lead"
                        data-testid="custom-role-name-input"
                        className="w-full h-9 px-3 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant mb-1">
                        Description
                      </label>
                      <input
                        type="text"
                        value={roleDescription}
                        onChange={(e) => setRoleDescription(e.target.value)}
                        placeholder="Scoped lead routing & reporting"
                        className="w-full h-9 px-3 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
                      />
                    </div>
                  </div>

                  <div>
                    <p className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant mb-2">
                      Allowed Company-Scoped Permissions
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {ALLOWED_CUSTOM_ROLE_PERMISSIONS.map((perm) => {
                        const checked = rolePermissions.includes(perm);
                        return (
                          <label
                            key={perm}
                            className="flex items-center gap-2 p-2 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 text-xs cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleRolePermission(perm)}
                              className="rounded"
                            />
                            <span>{isSimple ? PERMISSION_LABELS[perm] : `${PERMISSION_LABELS[perm]} (${perm})`}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={savingRole}
                    data-testid="custom-role-submit-btn"
                    className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded-md cursor-pointer"
                  >
                    {savingRole ? 'Saving Role...' : 'Save Company Custom Role'}
                  </button>
                </form>
              ) : (
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Only the Company Owner / Company Admin can create or delete custom roles.
                </p>
              )}

              {!isSimple && (
                <div className="p-3 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-900 dark:text-amber-200 space-y-1">
                  <p className="font-semibold flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    <span>Hard Privilege Ceiling (Blocked from Custom Roles)</span>
                  </p>
                  <p className="font-mono break-words">
                    {FORBIDDEN_CUSTOM_ROLE_PERMISSIONS.join(', ')}
                  </p>
                </div>
              )}
            </div>

            {/* Existing Custom Roles List */}
            <div className="lg:col-span-5 studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                Custom Roles ({teamCustomRoles.length})
              </h3>
              {teamCustomRoles.length === 0 ? (
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  No custom roles created yet. Default <code className="font-mono">company_staff</code> bounds apply.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {teamCustomRoles.map((role) => (
                    <div
                      key={role.id}
                      data-testid={`custom-role-card-${role.id}`}
                      className="p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                            {role.name}
                          </p>
                          {role.description && (
                            <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                              {role.description}
                            </p>
                          )}
                        </div>
                        {isCompanyAdmin && (
                          <button
                            type="button"
                            aria-label={`Delete role ${role.name}`}
                            onClick={() => {
                              if (guardLockWrite()) return;
                              void actions
                                .deleteCustomRole(role.id)
                                .then(() => notify(`Deleted custom role "${role.name}".`))
                                .catch((err) => fail(err, 'Delete role failed.'));
                            }}
                            className="p-1 text-light-on-surface-variant hover:text-red-600 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {role.permissions.map((p) => (
                          <span
                            key={p}
                            className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant"
                          >
                            {isSimple ? PERMISSION_LABELS[p] : p}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          4. LEAD & DEAL COLLABORATION (Share + Assign + Recoverable Transfer)
         ===================================================================== */}
      {activeSection === 'team-collaboration' && (
        <div data-testid="team-section-collaboration" className="space-y-5">
          {/* Panel A: Scoped Lead & Deal Sharing */}
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Share2 className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>Scoped Record Sharing (Preview Before Accept)</span>
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Share specific records with 1 member, selected members, or all team members via encrypted bounded-TTL staging.
                </p>
              </div>
            </div>

            <form onSubmit={handleCreateShare} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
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
                <label className="block text-[11px] font-medium mb-1">Recipient Scope</label>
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

              <button
                type="submit"
                disabled={sharingBusy || entityOptions.share.length === 0}
                data-testid="share-submit-btn"
                className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-50 rounded-md inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{sharingBusy ? 'Staging...' : 'Stage Scoped Share'}</span>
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
                {previewedShare.share.status === 'pending' && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid={`share-accept-btn-${previewedShare.share.id}`}
                      onClick={() => void handleShareAction(previewedShare.share.id, 'accept')}
                      className="h-8 px-3 bg-emerald-600 text-white font-semibold rounded cursor-pointer"
                    >
                      Accept into Workspace
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleShareAction(previewedShare.share.id, 'reject')}
                      className="h-8 px-3 bg-white dark:bg-slate-800 border border-light-outline-variant dark:border-dark-outline-variant rounded cursor-pointer"
                    >
                      Reject
                    </button>
                  </div>
                )}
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
                      </p>
                      <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        To: {s.recipientEmail} · Scope: {s.scope}
                        {!isSimple && ` · SHA-256: ${s.payloadSha256.slice(0, 12)}…`}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid={`share-preview-btn-${s.id}`}
                        onClick={() => void handleShareAction(s.id, 'preview')}
                        className="h-7 px-2.5 text-[11px] font-medium border border-light-outline-variant dark:border-dark-outline-variant rounded inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Eye className="w-3 h-3" />
                        <span>Preview</span>
                      </button>
                      {s.status === 'pending' && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleShareAction(s.id, 'accept')}
                            className="h-7 px-2.5 text-[11px] font-semibold bg-emerald-600 text-white rounded cursor-pointer"
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleShareAction(s.id, 'revoke')}
                            className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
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
                disabled={assignBusy || contacts.length === 0}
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
                <span>Recoverable Ownership Transfers (SHA-256 Verified)</span>
              </h3>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                Multi-stage handoff: stage encrypted payload → destination pulls &amp; computes SHA-256 → verified commit. Original stays intact if verification fails.
              </p>
            </div>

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
                <label className="block text-[11px] font-medium mb-1">Destination Owner</label>
                <select
                  value={transferTargetUid || activeTeammatePool[0]?.uid || ''}
                  onChange={(e) => setTransferTargetUid(e.target.value)}
                  className="w-full h-9 px-2.5 text-xs bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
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
                disabled={transferBusyId === 'create' || entityOptions.transfer.length === 0}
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
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="transfer-commit-btn"
                    onClick={() =>
                      void handleCommitTransfer(
                        pulledTransferPreview.transfer.id,
                        pulledTransferPreview.computedSha256
                      )
                    }
                    className="h-8 px-3 bg-emerald-600 text-white font-semibold rounded cursor-pointer"
                  >
                    Verify SHA-256 &amp; Commit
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

                    {tx.status === 'awaiting_destination_ack' && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={transferBusyId === tx.id}
                          data-testid={`transfer-pull-btn-${tx.id}`}
                          onClick={() => void handlePullAndVerifyTransfer(tx.id)}
                          className="h-7 px-2.5 text-[11px] font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded cursor-pointer"
                        >
                          Pull &amp; Verify SHA-256
                        </button>
                        <button
                          type="button"
                          disabled={transferBusyId === tx.id}
                          onClick={() => void handleCancelTransfer(tx.id)}
                          className="h-7 px-2.5 text-[11px] font-medium text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* =====================================================================
          5. PERFORMANCE & REVENUE (Single Closed-Won Rule, Aggregate Only)
         ===================================================================== */}
      {activeSection === 'team-performance' && (
        <div data-testid="team-section-performance" className="space-y-5">
          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                <Award className="w-4 h-4 text-emerald-600" />
                <span>Revenue Attribution Rule: {teamSettings.attributionRule}</span>
              </h3>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                Each member publishes verified aggregate totals from their own BYOS storage—private deal notes and client lists stay isolated.
              </p>
            </div>
            <button
              type="button"
              disabled={attestingPerf}
              data-testid="publish-performance-attestation-btn"
              onClick={() => void handleAttestPerformance()}
              className="studio-press h-9 px-4 text-xs font-semibold bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary rounded-md inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>{attestingPerf ? 'Publishing...' : 'Publish My Verified Metrics'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Your Local Closed-Won Revenue
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {formatCurrency(localPerformanceSnapshot.closedWonValue, currency)}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {localPerformanceSnapshot.closedWonCount} won deal{localPerformanceSnapshot.closedWonCount === 1 ? '' : 's'}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Your Local Open Pipeline
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface mt-1">
                {formatCurrency(localPerformanceSnapshot.openPipelineValue, currency)}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {localPerformanceSnapshot.openDealsCount} open deal{localPerformanceSnapshot.openDealsCount === 1 ? '' : 's'}
              </p>
            </div>

            <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4">
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Attested Team Closed-Won
              </p>
              <p className="text-2xl font-semibold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 mt-1">
                {formatCurrency(totalAttestedClosedWon, currency)}
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                {teamPerformanceAttestations.length} reporting member{teamPerformanceAttestations.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>

          <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
              Team Revenue Leaderboard (Aggregate Attestations)
            </h3>
            {teamPerformanceAttestations.length === 0 ? (
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Click &ldquo;Publish My Verified Metrics&rdquo; above to post your verified Closed-Won totals to the team leaderboard.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-light-outline-variant dark:border-dark-outline-variant text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      <th className="py-2 pr-3 font-medium">Member</th>
                      <th className="py-2 pr-3 font-medium">Closed-Won Value</th>
                      <th className="py-2 pr-3 font-medium">Won Deals</th>
                      {!isSimple && (
                        <>
                          <th className="py-2 pr-3 font-medium">Open Pipeline</th>
                          <th className="py-2 pr-3 font-medium">Contacts</th>
                          <th className="py-2 pr-3 font-medium">Completed Tasks</th>
                        </>
                      )}
                      <th className="py-2 font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                    {teamPerformanceAttestations.map((row) => (
                      <tr key={row.uid} data-testid={`performance-row-${row.uid}`}>
                        <td className="py-2.5 pr-3">
                          <p className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                            {row.displayName}
                          </p>
                          <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {row.email}
                          </p>
                        </td>
                        <td className="py-2.5 pr-3 font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                          {formatCurrency(row.closedWonValue, currency)}
                        </td>
                        <td className="py-2.5 pr-3 font-mono">{row.closedWonCount}</td>
                        {!isSimple && (
                          <>
                            <td className="py-2.5 pr-3 font-mono">
                              {formatCurrency(row.openPipelineValue, currency)}
                            </td>
                            <td className="py-2.5 pr-3 font-mono">{row.contactsCount}</td>
                            <td className="py-2.5 pr-3 font-mono">{row.activitiesCompletedCount}</td>
                          </>
                        )}
                        <td className="py-2.5 text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          {formatShortDate(row.updatedAt)}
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

      {/* =====================================================================
          6. TEAM ACTIVITY & SETTINGS (All Persisted in BYOS)
         ===================================================================== */}
      {activeSection === 'team-settings' && (
        <div data-testid="team-section-settings" className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Team Policy Settings */}
            <div className="lg:col-span-6 studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Sliders className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>Team Governance &amp; BYOS Settings</span>
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Team settings, notifications, and activity logs persist in your BYOS storage (`team_settings.json`, `team_notifications.json`, `team_activity.json`).
                </p>
              </div>

              <div className="space-y-2.5 text-xs">
                <label className="flex items-center justify-between gap-3 p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 cursor-pointer">
                  <div>
                    <p className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                      Enable Automated Round-Robin Lead Routing
                    </p>
                    <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      Company Owner toggle allowing round-robin distribution across active team members.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    disabled={!isCompanyAdmin || savingSettings}
                    data-testid="team-round-robin-toggle"
                    checked={teamSettings.roundRobinEnabled}
                    onChange={(e) => {
                      if (guardLockWrite()) return;
                      void actions
                        .toggleTeamRoundRobin(e.target.checked)
                        .then(() =>
                          notify(
                            e.target.checked
                              ? 'Enabled Round-Robin lead assignment.'
                              : 'Disabled Round-Robin lead assignment.'
                          )
                        )
                        .catch((err) => fail(err, 'Unable to update round-robin setting.'));
                    }}
                    className="h-4 w-4 rounded cursor-pointer"
                  />
                </label>

                <label className="flex items-center justify-between gap-3 p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 cursor-pointer">
                  <div>
                    <p className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                      Require Share Preview Before Accepting
                    </p>
                    <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      Inspect field payload &amp; SHA-256 hash prior to draining shared records.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    disabled={savingSettings}
                    checked={teamSettings.requireSharePreviewBeforeAccept}
                    onChange={(e) =>
                      void handleUpdateTeamSetting({
                        requireSharePreviewBeforeAccept: e.target.checked,
                      })
                    }
                    className="h-4 w-4 rounded cursor-pointer"
                  />
                </label>

                {!isSimple && (
                  <>
                    <label className="flex items-center justify-between gap-3 p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 cursor-pointer">
                      <span>Notify on Team Invitations</span>
                      <input
                        type="checkbox"
                        disabled={savingSettings}
                        checked={teamSettings.notifyOnInvite}
                        onChange={(e) =>
                          void handleUpdateTeamSetting({ notifyOnInvite: e.target.checked })
                        }
                        className="h-4 w-4 rounded cursor-pointer"
                      />
                    </label>
                    <label className="flex items-center justify-between gap-3 p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 cursor-pointer">
                      <span>Notify on Scoped Record Shares</span>
                      <input
                        type="checkbox"
                        disabled={savingSettings}
                        checked={teamSettings.notifyOnShare}
                        onChange={(e) =>
                          void handleUpdateTeamSetting({ notifyOnShare: e.target.checked })
                        }
                        className="h-4 w-4 rounded cursor-pointer"
                      />
                    </label>
                    <label className="flex items-center justify-between gap-3 p-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low/50 dark:bg-dark-surface-container-low/50 cursor-pointer">
                      <span>Notify on Ownership Transfers</span>
                      <input
                        type="checkbox"
                        disabled={savingSettings}
                        checked={teamSettings.notifyOnTransfer}
                        onChange={(e) =>
                          void handleUpdateTeamSetting({ notifyOnTransfer: e.target.checked })
                        }
                        className="h-4 w-4 rounded cursor-pointer"
                      />
                    </label>
                  </>
                )}
              </div>
            </div>

            {/* Notifications & Activity Audit Log */}
            <div className="lg:col-span-6 space-y-5">
              <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                    <Bell className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                    <span>Team Notifications ({teamNotifications.length})</span>
                  </h3>
                  {unreadNotificationsCount > 0 && (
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
                    No notifications recorded yet.
                  </p>
                ) : (
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {teamNotifications.map((n) => (
                      <div
                        key={n.id}
                        className="p-2.5 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant text-xs flex items-start justify-between gap-2"
                      >
                        <div>
                          <p className="font-semibold text-light-on-surface dark:text-dark-on-surface">
                            {n.title}
                          </p>
                          <p className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {n.message}
                          </p>
                        </div>
                        {!n.read && (
                          <button
                            type="button"
                            onClick={() => actions.markTeamNotificationsRead(n.id)}
                            className="text-[11px] font-semibold text-light-primary dark:text-dark-primary cursor-pointer"
                          >
                            Read
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="studio-card bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-5 space-y-3">
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface flex items-center gap-2">
                  <Activity className="w-4 h-4 text-light-primary dark:text-dark-primary" />
                  <span>BYOS Team Activity Log ({teamActivity.length})</span>
                </h3>
                {teamActivity.length === 0 ? (
                  <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    Team governance, sharing, assignment, and transfer events appear here and sync to your BYOS folder.
                  </p>
                ) : (
                  <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant max-h-64 overflow-y-auto">
                    {teamActivity.map((act) => (
                      <div key={act.id} className="py-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-light-on-surface dark:text-dark-on-surface">
                            {act.summary}
                          </span>
                          <span className="text-[10px] font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">
                            {formatShortDate(act.createdAt)}
                          </span>
                        </div>
                        {!isSimple && (
                          <p className="text-[11px] font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {act.action} · {act.actorEmail}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {!isCompanyAdmin && (
            <div className="p-3 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-lg text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>Some governance toggles are restricted to the Company Owner / Company Admin.</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
