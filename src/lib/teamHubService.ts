import crypto from 'node:crypto';
import {
  EncryptedTtlSpool,
  SpoolError,
  computeSha256Hex,
  defaultEncryptedSpool,
} from './encryptedTtlSpool.ts';
import {
  AuthoritativeSeatBreakdown,
  BillingHttpError,
  computeAuthoritativeSeatBreakdown,
} from './dodoBilling.ts';
import { sanitizeExternalText } from './sanitization.ts';
import type {
  ByosPersistenceMode,
  TeamHubByosBundle,
  TeamHubByosPersistenceAdapter,
} from './serverByosBroker.ts';
import type { CloudByosProviderId } from './googleByosTokens.ts';
import type {
  CompanyCustomRole,
  CustomRolePermissionKey,
  HandoverSagaStage,
  TeamNotificationItem,
  TeamSettingsDoc,
} from '../types/crm.ts';
import {
  ALLOWED_CUSTOM_ROLE_PERMISSIONS as CANONICAL_CUSTOM_ROLE_PERMISSIONS,
  normalizeCustomRolePermissions,
} from '../types/crm.ts';
import { getDefaultTeamSettings } from './byosPartitionEngine.ts';
import type { AuthoritativeMemberRecord, HandoverOperationRecord, WorkspaceHandoverStateSnapshot } from './handoverPersistence.ts';

export type { CompanyCustomRole, CustomRolePermissionKey };

export const ALLOWED_CUSTOM_ROLE_PERMISSIONS = new Set<CustomRolePermissionKey>(
  CANONICAL_CUSTOM_ROLE_PERMISSIONS
);

// Tenant isolation & admin-protected guard: custom roles may only enable the exact 15
// delegated workspace permissions and can never grant platform, cross-tenant, or
// Company Admin protected capabilities.
export const CROSS_TENANT_FORBIDDEN_PERMISSIONS = new Set<string>([
  'master_admin',
  'admin_staff',
  'cross_company_access',
]);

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

export type SharePermissionLevel = 'view' | 'edit';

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
  permission?: SharePermissionLevel;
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

export interface TeamCallerContext {
  uid: string;
  email: string;
  displayName?: string;
  role: 'master_admin' | 'admin_staff' | 'company_admin' | 'company_staff';
  companyId?: string;
  isMaster?: boolean;
}

export interface WorkspaceTeamState {
  workspace: {
    id: string;
    ownerId: string;
    ownerEmail: string;
    ownerName: string;
    plan: string;
    licenseStatus: string;
    baseSeats: number;
    extraSeats: number;
    licenseExpiresAt: Date | null;
    licenseGraceEndsAt: Date | null;
    suspended: boolean;
  };
  members: Map<string, TeamMemberDirectoryEntry>;
  invites: Map<string, TeamInviteEntry>;
  customRoles: Map<string, CompanyCustomRole>;
  shares: Map<string, ScopedShareCoordination>;
  assignments: Map<string, LeadAssignmentRecord>;
  transfers: Map<string, OwnershipTransferCoordination>;
  attestations: Map<string, MemberRevenueAttestation>;
  teamNotifications: TeamNotificationItem[];
  teamSettings: TeamSettingsDoc;
  roundRobinEnabled: boolean;
  roundRobinCursor: number;
  authoritativeBilling?: {
    synced: boolean;
    activeStaffCount?: number;
    pendingInvitesCount?: number;
    suspendedMembersCount?: number;
    entitlements?: Parameters<typeof computeAuthoritativeSeatBreakdown>[0]['entitlements'];
    syncedAt?: string;
  };
}

function nowIso(now = new Date()): string {
  return now.toISOString();
}

export class TeamHubService {
  private readonly workspaces = new Map<string, WorkspaceTeamState>();
  private readonly hydratedWorkspaces = new Set<string>();
  private readonly hydrationInFlight = new Map<
    string,
    Promise<{ mode: ByosPersistenceMode; provider: CloudByosProviderId | 'local-folder' | 'none' }>
  >();
  private readonly spool: EncryptedTtlSpool;
  private readonly byosPersistence?: TeamHubByosPersistenceAdapter;

  constructor(options: {
    spool?: EncryptedTtlSpool;
    byosPersistence?: TeamHubByosPersistenceAdapter;
  } = {}) {
    this.spool = options.spool ?? defaultEncryptedSpool;
    this.byosPersistence = options.byosPersistence;
  }

  public reset(): void {
    this.workspaces.clear();
    this.hydratedWorkspaces.clear();
    this.hydrationInFlight.clear();
  }

  public getMemberLiveStatus(
    workspaceId: string,
    uid: string
  ): 'active' | 'suspended' | 'revoked' | null {
    return this.workspaces.get(workspaceId)?.members.get(uid)?.status ?? null;
  }

  public applyAuthoritativeHandoverMemberState(
    workspaceId: string,
    authMember: AuthoritativeMemberRecord,
    authOp?: HandoverOperationRecord | null
  ): TeamMemberDirectoryEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    const existing = state.members.get(authMember.uid);
    const role: 'company_admin' | 'company_staff' =
      authMember.role || existing?.systemRole || 'company_staff';
    const merged: TeamMemberDirectoryEntry = {
      uid: authMember.uid,
      email: (authMember.email || existing?.email || `${authMember.uid}@veylo-crm.local`).toLowerCase(),
      displayName: authMember.displayName || existing?.displayName || authMember.email || authMember.uid,
      workspaceId,
      companyId: authMember.companyId || existing?.companyId || workspaceId,
      systemRole: role,
      customRoleId: existing?.customRoleId ?? null,
      customRoleName: existing?.customRoleName ?? null,
      status: authMember.status,
      handoverPending: authMember.handoverPending,
      handoverOperationId: authMember.handoverOperationId ?? authOp?.operationId ?? null,
      handoverStage: authMember.handoverStage ?? authOp?.stage ?? null,
      handoverCrmVerified: Boolean(
        authOp?.crmIntegrityPassed ||
          authMember.handoverStage === 'crm_verified' ||
          authMember.handoverStage === 'ai_transferred' ||
          authMember.handoverStage === 'completed'
      ),
      handoverAiStatus: authOp?.aiHandoverStatus ?? (authMember.handoverStage === 'completed' ? 'not_applicable' : null),
      handoverAiTransferredCredits: authOp?.aiTransferredCredits ?? existing?.handoverAiTransferredCredits ?? 0,
      handoverReason: authMember.handoverReason ?? authOp?.reason ?? null,
      handoverSuspendedAt: authMember.handoverSuspendedAt ?? authOp?.suspendedAt ?? null,
      handoverSuspendedByUid: authMember.handoverSuspendedByUid ?? authOp?.suspendedByUid ?? null,
      handoverReplacementUid: authMember.handoverReplacementUid ?? authOp?.replacementUid ?? null,
      handoverCompletedAt: authMember.handoverCompletedAt ?? authOp?.completedAt ?? null,
      handoverCompletedByUid: authMember.handoverCompletedByUid ?? authOp?.completedByUid ?? null,
      joinedAt: existing?.joinedAt || authMember.updatedAt,
      updatedAt: authMember.updatedAt,
    };
    state.members.set(authMember.uid, merged);
    return {
      ...merged,
      customRoleName: merged.customRoleId
        ? state.customRoles.get(merged.customRoleId)?.name ?? null
        : null,
    };
  }

  public applyAuthoritativeHandoverSnapshot(
    workspaceId: string,
    snapshot: WorkspaceHandoverStateSnapshot
  ): void {
    for (const member of snapshot.members.values()) {
      const op =
        (member.handoverOperationId && snapshot.operationsById.get(member.handoverOperationId)) ||
        snapshot.operationsByUid.get(member.uid) ||
        null;
      this.applyAuthoritativeHandoverMemberState(workspaceId, member, op);
    }
    for (const op of snapshot.operationsByUid.values()) {
      if (snapshot.members.has(op.departingUid)) continue;
      const state = this.getOrSeedWorkspace(workspaceId);
      const existing = state.members.get(op.departingUid);
      if (existing) {
        existing.handoverPending = op.handoverPending;
        existing.handoverOperationId = op.operationId;
        existing.handoverStage = op.stage;
        existing.handoverCrmVerified = op.crmIntegrityPassed;
        existing.handoverAiStatus = op.aiHandoverStatus;
        existing.handoverAiTransferredCredits = op.aiTransferredCredits;
        existing.handoverReplacementUid = op.replacementUid ?? existing.handoverReplacementUid ?? null;
        existing.handoverReason = op.reason ?? existing.handoverReason ?? null;
        existing.handoverSuspendedAt = op.suspendedAt ?? existing.handoverSuspendedAt ?? null;
        existing.handoverSuspendedByUid = op.suspendedByUid ?? existing.handoverSuspendedByUid ?? null;
        existing.handoverCompletedAt = op.completedAt ?? existing.handoverCompletedAt ?? null;
        existing.handoverCompletedByUid = op.completedByUid ?? existing.handoverCompletedByUid ?? null;
        if (op.stage === 'completed') {
          existing.status = 'revoked';
        }
      }
    }
  }

  public removeWorkspaceState(workspaceId: string): void {
    this.workspaces.delete(workspaceId);
    this.hydratedWorkspaces.delete(workspaceId);
  }

  public getOrSeedWorkspace(
    workspaceId: string,
    seed?: Partial<WorkspaceTeamState['workspace']>
  ): WorkspaceTeamState {
    const existing = this.workspaces.get(workspaceId);
    if (existing) {
      if (seed) {
        existing.workspace = {
          ...existing.workspace,
          ...seed,
        };
      }
      return existing;
    }
    const ownerId = seed?.ownerId || workspaceId;
    const ownerEmail = (seed?.ownerEmail || 'owner@veylo-crm.local').toLowerCase();
    const ownerName = seed?.ownerName || 'Workspace Owner';
    const newState: WorkspaceTeamState = {
      workspace: {
        id: workspaceId,
        ownerId,
        ownerEmail,
        ownerName,
        plan: seed?.plan || 'team',
        licenseStatus: seed?.licenseStatus || 'active',
        baseSeats: seed?.baseSeats ?? 5,
        extraSeats: seed?.extraSeats ?? 0,
        licenseExpiresAt: seed?.licenseExpiresAt ?? null,
        licenseGraceEndsAt: seed?.licenseGraceEndsAt ?? null,
        suspended: seed?.suspended ?? false,
      },
      members: new Map(),
      invites: new Map(),
      customRoles: new Map(),
      shares: new Map(),
      assignments: new Map(),
      transfers: new Map(),
      attestations: new Map(),
      teamNotifications: [],
      teamSettings: getDefaultTeamSettings(nowIso()),
      roundRobinEnabled: false,
      roundRobinCursor: 0,
    };
    newState.members.set(ownerId, {
      uid: ownerId,
      email: ownerEmail,
      displayName: ownerName,
      workspaceId,
      companyId: workspaceId,
      systemRole: 'company_admin',
      status: 'active',
      joinedAt: nowIso(),
      updatedAt: nowIso(),
    });
    this.workspaces.set(workspaceId, newState);
    return newState;
  }

  public syncWorkspaceBilling(
    workspaceId: string,
    billing: {
      ownerId?: string;
      ownerEmail?: string;
      ownerName?: string;
      plan?: string;
      licenseStatus?: string;
      baseSeats?: number;
      extraSeats?: number;
      licenseExpiresAt?: Date | null;
      licenseGraceEndsAt?: Date | null;
      suspended?: boolean;
      activeStaffCount?: number;
      pendingInvitesCount?: number;
      suspendedMembersCount?: number;
      entitlements?: Parameters<typeof computeAuthoritativeSeatBreakdown>[0]['entitlements'];
      syncedAt?: string;
    }
  ): WorkspaceTeamState {
    const state = this.getOrSeedWorkspace(workspaceId, {
      ...(billing.ownerId ? { ownerId: billing.ownerId } : {}),
      ...(billing.ownerEmail ? { ownerEmail: billing.ownerEmail.toLowerCase() } : {}),
      ...(billing.ownerName ? { ownerName: billing.ownerName } : {}),
      ...(billing.plan !== undefined ? { plan: billing.plan } : {}),
      ...(billing.licenseStatus !== undefined ? { licenseStatus: billing.licenseStatus } : {}),
      ...(billing.baseSeats !== undefined ? { baseSeats: Math.max(0, Math.floor(billing.baseSeats)) } : {}),
      ...(billing.extraSeats !== undefined ? { extraSeats: Math.max(0, Math.floor(billing.extraSeats)) } : {}),
      ...(billing.licenseExpiresAt !== undefined ? { licenseExpiresAt: billing.licenseExpiresAt } : {}),
      ...(billing.licenseGraceEndsAt !== undefined ? { licenseGraceEndsAt: billing.licenseGraceEndsAt } : {}),
      ...(billing.suspended !== undefined ? { suspended: billing.suspended } : {}),
    });

    if (billing.ownerId) {
      const existingOwner = state.members.get(billing.ownerId);
      if (!existingOwner) {
        state.members.set(billing.ownerId, {
          uid: billing.ownerId,
          email: (billing.ownerEmail || state.workspace.ownerEmail || 'owner@veylo-crm.local').toLowerCase(),
          displayName: billing.ownerName || state.workspace.ownerName || 'Workspace Owner',
          workspaceId,
          companyId: workspaceId,
          systemRole: 'company_admin',
          status: 'active',
          joinedAt: nowIso(),
          updatedAt: nowIso(),
        });
      } else {
        existingOwner.systemRole = 'company_admin';
        existingOwner.status = 'active';
      }
    }

    state.authoritativeBilling = {
      synced: true,
      activeStaffCount:
        billing.activeStaffCount !== undefined
          ? Math.max(0, Math.floor(billing.activeStaffCount))
          : state.authoritativeBilling?.activeStaffCount,
      pendingInvitesCount:
        billing.pendingInvitesCount !== undefined
          ? Math.max(0, Math.floor(billing.pendingInvitesCount))
          : state.authoritativeBilling?.pendingInvitesCount,
      suspendedMembersCount:
        billing.suspendedMembersCount !== undefined
          ? Math.max(0, Math.floor(billing.suspendedMembersCount))
          : state.authoritativeBilling?.suspendedMembersCount,
      entitlements:
        billing.entitlements !== undefined
          ? billing.entitlements
          : state.authoritativeBilling?.entitlements,
      syncedAt: billing.syncedAt || nowIso(),
    };

    return state;
  }

  public async hydrateWorkspace(
    workspaceId: string,
    opts: { force?: boolean; storageProvider?: string } = {}
  ): Promise<{ mode: ByosPersistenceMode; provider: CloudByosProviderId | 'local-folder' | 'none' }> {
    const state = this.getOrSeedWorkspace(workspaceId);
    if (!this.byosPersistence) {
      return {
        mode: opts.storageProvider === 'local-folder' ? 'single_device_local_only' : 'byos_disconnected',
        provider: opts.storageProvider === 'local-folder' ? 'local-folder' : 'none',
      };
    }
    const persistence = this.byosPersistence;
    if (!opts.force && this.hydratedWorkspaces.has(workspaceId)) {
      return persistence.getPersistenceMode(workspaceId, opts.storageProvider);
    }
    const existingInFlight = this.hydrationInFlight.get(workspaceId);
    if (!opts.force && existingInFlight) {
      return existingInFlight;
    }
    const runHydration = (async (): Promise<{
      mode: ByosPersistenceMode;
      provider: CloudByosProviderId | 'local-folder' | 'none';
    }> => {
    const loaded = await persistence.loadTeamHubBundle(workspaceId).catch(() => ({
      mode: (opts.storageProvider === 'local-folder' ? 'single_device_local_only' : 'byos_disconnected') as ByosPersistenceMode,
      provider: null,
      bundle: null,
      teamSettings: null,
    }));
    if (loaded.bundle) {
      for (const role of loaded.bundle.customRoles || []) {
        if (role?.id && !state.customRoles.has(role.id)) {
          const normalized = normalizeCustomRolePermissions(role.permissions);
          state.customRoles.set(role.id, {
            ...role,
            permissions: normalized.permissions,
            ...(normalized.removedLegacyPermissions.length > 0
              ? { removedLegacyPermissions: normalized.removedLegacyPermissions }
              : {}),
          });
        }
      }
      for (const [uid, roleId] of Object.entries(loaded.bundle.memberCustomRoleAssignments || {})) {
        const m = state.members.get(uid);
        if (m && m.customRoleId === undefined) {
          m.customRoleId = roleId ?? null;
        }
      }
      for (const asg of loaded.bundle.leadAssignments || []) {
        if (asg?.id && !state.assignments.has(asg.id)) {
          state.assignments.set(asg.id, asg);
        }
      }
      for (const att of loaded.bundle.attestations || []) {
        if (att?.uid && !state.attestations.has(att.uid)) {
          state.attestations.set(att.uid, att);
        }
      }
      for (const shr of loaded.bundle.completedShareHistory || []) {
        if (shr?.id && !state.shares.has(shr.id)) {
          state.shares.set(shr.id, shr);
        }
      }
      for (const shr of loaded.bundle.pendingShares || []) {
        if (shr?.id && !state.shares.has(shr.id)) {
          state.shares.set(shr.id, shr);
        }
      }
      for (const txf of loaded.bundle.completedTransferHistory || []) {
        if (txf?.id && !state.transfers.has(txf.id)) {
          state.transfers.set(txf.id, txf);
        }
      }
      for (const txf of loaded.bundle.pendingTransfers || []) {
        if (txf?.id && !state.transfers.has(txf.id)) {
          state.transfers.set(txf.id, txf);
        }
      }
      if (typeof loaded.bundle.roundRobinCursor === 'number' && state.roundRobinCursor === 0) {
        state.roundRobinCursor = loaded.bundle.roundRobinCursor;
      }
      if (Array.isArray(loaded.bundle.teamNotifications) && state.teamNotifications.length === 0) {
        state.teamNotifications = loaded.bundle.teamNotifications;
      }
    }
    if (loaded.teamSettings) {
      state.teamSettings = {
        ...state.teamSettings,
        ...loaded.teamSettings,
      };
      state.roundRobinEnabled = Boolean(loaded.teamSettings.roundRobinEnabled);
    }
    if (loaded.mode === 'cloud_byos_server_brokered') {
      this.hydratedWorkspaces.add(workspaceId);
      return {
        mode: loaded.mode,
        provider: loaded.provider ?? 'none',
      };
    }
    return persistence.getPersistenceMode(workspaceId, opts.storageProvider);
    })();
    if (!opts.force) {
      this.hydrationInFlight.set(workspaceId, runHydration);
    }
    try {
      return await runHydration;
    } finally {
      if (this.hydrationInFlight.get(workspaceId) === runHydration) {
        this.hydrationInFlight.delete(workspaceId);
      }
    }
  }

  public async persistWorkspace(
    workspaceId: string
  ): Promise<{ saved: boolean; mode: ByosPersistenceMode; provider: CloudByosProviderId | null }> {
    if (!this.byosPersistence) {
      return { saved: false, mode: 'byos_disconnected', provider: null };
    }
    const state = this.getOrSeedWorkspace(workspaceId);
    const memberCustomRoleAssignments: Record<string, string | null> = {};
    for (const [uid, member] of state.members.entries()) {
      memberCustomRoleAssignments[uid] = member.customRoleId ?? null;
    }
    const bundle: TeamHubByosBundle = {
      schemaVersion: 2,
      workspaceId,
      customRoles: Array.from(state.customRoles.values()),
      memberCustomRoleAssignments,
      leadAssignments: Array.from(state.assignments.values()),
      roundRobinCursor: state.roundRobinCursor,
      teamNotifications: state.teamNotifications.slice(0, 100),
      attestations: Array.from(state.attestations.values()),
      completedShareHistory: Array.from(state.shares.values()).filter((s) => s.status !== 'pending'),
      pendingShares: Array.from(state.shares.values()).filter((s) => s.status === 'pending'),
      completedTransferHistory: Array.from(state.transfers.values()).filter(
        (t) =>
          t.status === 'completed' ||
          t.status === 'failed' ||
          t.status === 'cancelled' ||
          t.status === 'expired'
      ),
      pendingTransfers: Array.from(state.transfers.values()).filter(
        (t) =>
          t.status === 'initiated' ||
          t.status === 'staged' ||
          t.status === 'awaiting_destination_ack' ||
          t.status === 'destination_verified'
      ),
      updatedAt: nowIso(),
    };
    state.teamSettings = {
      ...state.teamSettings,
      roundRobinEnabled: state.roundRobinEnabled,
      updatedAt: nowIso(),
    };
    return this.byosPersistence.saveTeamHubBundle(workspaceId, bundle, state.teamSettings);
  }

  public async getPersistenceStatus(
    workspaceId: string,
    caller: TeamCallerContext,
    storageProvider?: string
  ): Promise<{ mode: ByosPersistenceMode; provider: CloudByosProviderId | 'local-folder' | 'none' }> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    if (!this.byosPersistence) {
      return {
        mode: storageProvider === 'local-folder' ? 'single_device_local_only' : 'byos_disconnected',
        provider: storageProvider === 'local-folder' ? 'local-folder' : 'none',
      };
    }
    return this.byosPersistence.getPersistenceMode(workspaceId, storageProvider);
  }

  public getTeamSettings(workspaceId: string, caller: TeamCallerContext): TeamSettingsDoc {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    return {
      ...state.teamSettings,
      roundRobinEnabled: state.roundRobinEnabled,
    };
  }

  public updateTeamSettings(
    workspaceId: string,
    caller: TeamCallerContext,
    patch: Partial<Pick<TeamSettingsDoc, 'roundRobinEnabled' | 'allowMemberShares' | 'allowMemberTransfers'>>,
    now = new Date()
  ): TeamSettingsDoc {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCompanyAdmin(state, caller);
    if (typeof patch.roundRobinEnabled === 'boolean') {
      state.roundRobinEnabled = patch.roundRobinEnabled;
      state.teamSettings.roundRobinEnabled = patch.roundRobinEnabled;
    }
    if (typeof patch.allowMemberShares === 'boolean') {
      state.teamSettings.allowMemberShares = patch.allowMemberShares;
    }
    if (typeof patch.allowMemberTransfers === 'boolean') {
      state.teamSettings.allowMemberTransfers = patch.allowMemberTransfers;
    }
    state.teamSettings.updatedAt = now.toISOString();
    return { ...state.teamSettings };
  }

  private assertCanReadWorkspace(state: WorkspaceTeamState, caller: TeamCallerContext): void {
    if (caller.isMaster || caller.role === 'master_admin') return;
    if (caller.role === 'admin_staff') {
      throw new BillingHttpError(403, 'Platform support staff cannot access tenant Team Hub data.');
    }
    const isOwner = state.workspace.ownerId === caller.uid;
    const member = state.members.get(caller.uid);
    const sameCompany =
      (caller.companyId === state.workspace.id &&
        (caller.role === 'company_admin' || caller.role === 'company_staff')) ||
      caller.uid === state.workspace.id;
    if (!isOwner && (!member || member.status !== 'active') && !sameCompany) {
      throw new BillingHttpError(403, 'Forbidden: cross-company or revoked access denied.');
    }
    if (member && member.status !== 'active') {
      throw new BillingHttpError(403, 'Forbidden: your workspace membership is suspended or revoked.');
    }
  }

  private isCompanyAdminCaller(state: WorkspaceTeamState, caller: TeamCallerContext): boolean {
    if (caller.isMaster || caller.role === 'master_admin') return true;
    const member = state.members.get(caller.uid);
    const isOwner = state.workspace.ownerId === caller.uid;
    return (
      isOwner ||
      (caller.role === 'company_admin' &&
        (caller.companyId === state.workspace.id ||
          caller.uid === state.workspace.id ||
          member?.systemRole === 'company_admin'))
    );
  }

  private getCallerAssignedRole(
    state: WorkspaceTeamState,
    caller: TeamCallerContext
  ): CompanyCustomRole | null {
    const member = state.members.get(caller.uid);
    if (!member || member.status !== 'active' || !member.customRoleId) return null;
    const rawRole = state.customRoles.get(member.customRoleId);
    if (!rawRole || rawRole.companyId !== state.workspace.id) return null;
    const normalized = normalizeCustomRolePermissions(rawRole.permissions);
    return {
      ...rawRole,
      permissions: normalized.permissions,
    };
  }

  public getEffectivePermissions(
    workspaceId: string,
    caller: TeamCallerContext
  ): {
    isCompanyAdmin: boolean;
    hasCustomRole: boolean;
    customRoleId: string | null;
    customRoleName: string | null;
    permissions: CustomRolePermissionKey[];
  } {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    if (this.isCompanyAdminCaller(state, caller)) {
      return {
        isCompanyAdmin: true,
        hasCustomRole: false,
        customRoleId: null,
        customRoleName: null,
        permissions: [...CANONICAL_CUSTOM_ROLE_PERMISSIONS],
      };
    }
    const assignedRole = this.getCallerAssignedRole(state, caller);
    return {
      isCompanyAdmin: false,
      hasCustomRole: Boolean(assignedRole),
      customRoleId: assignedRole?.id ?? null,
      customRoleName: assignedRole?.name ?? null,
      permissions: assignedRole ? [...assignedRole.permissions] : [],
    };
  }

  private assertAdminOrPermission(
    state: WorkspaceTeamState,
    caller: TeamCallerContext,
    permission: CustomRolePermissionKey,
    errorMessage?: string
  ): void {
    this.assertCanReadWorkspace(state, caller);
    if (this.isCompanyAdminCaller(state, caller)) return;
    const assignedRole = this.getCallerAssignedRole(state, caller);
    if (assignedRole?.permissions.includes(permission)) return;
    throw new BillingHttpError(
      403,
      errorMessage || `Forbidden: missing required "${permission}" permission.`
    );
  }

  private assertCompanyAdmin(state: WorkspaceTeamState, caller: TeamCallerContext): void {
    this.assertCanReadWorkspace(state, caller);
    if (!this.isCompanyAdminCaller(state, caller)) {
      throw new BillingHttpError(
        403,
        'Forbidden: only the Company Owner / Company Admin can manage roles, seats, or members.'
      );
    }
  }

  public getSeatBreakdown(workspaceId: string, caller: TeamCallerContext, now = new Date()): AuthoritativeSeatBreakdown {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    let inMemoryActiveStaff = 0;
    let inMemorySuspended = 0;
    for (const m of state.members.values()) {
      if (m.uid === state.workspace.ownerId) continue;
      if (m.status === 'active') inMemoryActiveStaff += 1;
      else if (m.status === 'suspended') inMemorySuspended += 1;
    }

    let inMemoryPendingInvites = 0;
    for (const inv of state.invites.values()) {
      const exp = new Date(inv.expiresAt).getTime();
      if (inv.status === 'pending' && (!Number.isFinite(exp) || exp > now.getTime())) {
        inMemoryPendingInvites += 1;
      }
    }

    const auth = state.authoritativeBilling;
    const activeStaffCount =
      auth?.synced && auth.activeStaffCount !== undefined
        ? auth.activeStaffCount
        : inMemoryActiveStaff;
    const reservedPendingInvitesCount =
      auth?.synced && auth.pendingInvitesCount !== undefined
        ? auth.pendingInvitesCount
        : inMemoryPendingInvites;
    const suspendedMembersCount =
      auth?.synced && auth.suspendedMembersCount !== undefined
        ? auth.suspendedMembersCount
        : inMemorySuspended;

    const breakdown = computeAuthoritativeSeatBreakdown({
      workspace: state.workspace,
      activeStaffCount,
      reservedPendingInvitesCount,
      suspendedMembersCount,
      entitlements: auth?.entitlements,
      now,
    });
    return {
      ...breakdown,
      ...(auth?.synced ? { entitlementSynced: true } : { entitlementSynced: false }),
    };
  }

  public listMembersAndInvites(
    workspaceId: string,
    caller: TeamCallerContext,
    now = new Date()
  ): {
    members: TeamMemberDirectoryEntry[];
    invites: TeamInviteEntry[];
    seats: AuthoritativeSeatBreakdown;
  } {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    const invites = Array.from(state.invites.values()).map((inv) => {
      if (inv.status === 'pending' && new Date(inv.expiresAt).getTime() <= now.getTime()) {
        return { ...inv, status: 'expired' as const };
      }
      return { ...inv };
    });

    const members = Array.from(state.members.values()).map((m) => ({
      ...m,
      customRoleName: m.customRoleId ? state.customRoles.get(m.customRoleId)?.name ?? null : null,
    }));

    return {
      members,
      invites,
      seats: this.getSeatBreakdown(workspaceId, caller, now),
    };
  }

  public createInvite(
    workspaceId: string,
    caller: TeamCallerContext,
    input: { email: string; customRoleId?: string | null },
    now = new Date()
  ): TeamInviteEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertAdminOrPermission(
      state,
      caller,
      'invite_team_members',
      'Forbidden: "Invite Team Members" permission is required to invite staff.'
    );

    const cleanEmail = sanitizeExternalText(input.email, 200).toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new BillingHttpError(400, 'Please enter a valid work email address.');
    }

    if (cleanEmail === state.workspace.ownerEmail.toLowerCase()) {
      throw new BillingHttpError(409, 'This email already belongs to the Company Owner.');
    }

    for (const m of state.members.values()) {
      if (m.email.toLowerCase() === cleanEmail && m.status === 'active') {
        throw new BillingHttpError(409, `${cleanEmail} is already an active workspace member.`);
      }
    }

    for (const inv of state.invites.values()) {
      if (
        inv.email.toLowerCase() === cleanEmail &&
        inv.status === 'pending' &&
        new Date(inv.expiresAt).getTime() > now.getTime()
      ) {
        throw new BillingHttpError(409, `A pending invitation already exists for ${cleanEmail}.`);
      }
    }

    if (input.customRoleId) {
      const role = state.customRoles.get(input.customRoleId);
      if (!role || role.companyId !== state.workspace.id) {
        throw new BillingHttpError(400, 'Selected custom role does not exist in this company.');
      }
      if (!this.isCompanyAdminCaller(state, caller)) {
        const callerRole = this.getCallerAssignedRole(state, caller);
        const callerPermSet = new Set(callerRole?.permissions || []);
        if (role.permissions.some((p) => !callerPermSet.has(p))) {
          throw new BillingHttpError(
            403,
            'Forbidden: cannot invite with a custom role granting permissions you do not hold.'
          );
        }
      }
    }

    const seats = this.getSeatBreakdown(workspaceId, caller, now);
    if (!seats.isPlanActive) {
      throw new BillingHttpError(
        403,
        'Activate or renew your workspace plan before inviting team members.'
      );
    }
    if (seats.availableSeats <= 0) {
      throw new BillingHttpError(
        403,
        `Seat Limit Reached (${seats.activeMembersCount - 1} active staff + ${seats.reservedPendingInvitesCount} pending / ${seats.totalAllowedStaff} allowed staff seats).`
      );
    }

    const id = `inv_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
    const code = `VY-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const created: TeamInviteEntry = {
      id,
      code,
      email: cleanEmail,
      workspaceId,
      companyId: workspaceId,
      systemRole: 'company_staff',
      customRoleId: input.customRoleId ?? null,
      status: 'pending',
      invitedByUid: caller.uid,
      invitedByEmail: caller.email.toLowerCase(),
      expiresAt,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    state.invites.set(id, created);
    return { ...created };
  }

  public revokeInvite(
    workspaceId: string,
    caller: TeamCallerContext,
    inviteId: string,
    now = new Date()
  ): TeamInviteEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertAdminOrPermission(
      state,
      caller,
      'invite_team_members',
      'Forbidden: "Invite Team Members" permission is required to revoke invitations.'
    );
    const existing = state.invites.get(inviteId);
    if (!existing) {
      throw new BillingHttpError(404, 'Invitation not found.');
    }
    if (existing.status !== 'pending') {
      throw new BillingHttpError(409, `Cannot revoke an invitation with status "${existing.status}".`);
    }
    existing.status = 'revoked';
    existing.updatedAt = now.toISOString();
    return { ...existing };
  }

  public acceptInvite(
    workspaceId: string,
    code: string,
    joiningUser: { uid: string; email: string; displayName?: string },
    now = new Date()
  ): TeamMemberDirectoryEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    const cleanCode = code.trim().toUpperCase();
    const cleanEmail = joiningUser.email.trim().toLowerCase();
    const inv = Array.from(state.invites.values()).find((i) => i.code === cleanCode);
    if (!inv) {
      throw new BillingHttpError(404, 'Invite code not found.');
    }
    if (inv.email.toLowerCase() !== cleanEmail) {
      throw new BillingHttpError(403, `This invite was issued for ${inv.email}.`);
    }
    if (inv.status !== 'pending') {
      throw new BillingHttpError(409, 'This invite has already been redeemed or revoked.');
    }
    if (new Date(inv.expiresAt).getTime() <= now.getTime()) {
      inv.status = 'expired';
      throw new BillingHttpError(410, 'This invite code has expired.');
    }

    let activeStaff = 0;
    for (const m of state.members.values()) {
      if (m.uid !== state.workspace.ownerId && m.status === 'active') activeStaff += 1;
    }
    const seats = computeAuthoritativeSeatBreakdown({
      workspace: state.workspace,
      activeStaffCount: activeStaff,
      reservedPendingInvitesCount: 0,
      now,
    });
    if (activeStaff >= seats.totalAllowedStaff) {
      throw new BillingHttpError(403, 'Seat Limit Reached: no free seats remain.');
    }

    inv.status = 'accepted';
    inv.updatedAt = now.toISOString();
    const member: TeamMemberDirectoryEntry = {
      uid: joiningUser.uid,
      email: cleanEmail,
      displayName: sanitizeExternalText(joiningUser.displayName || cleanEmail.split('@')[0], 120),
      workspaceId,
      companyId: workspaceId,
      systemRole: 'company_staff',
      customRoleId: inv.customRoleId ?? null,
      status: 'active',
      joinedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    state.members.set(joiningUser.uid, member);
    return { ...member };
  }

  public updateMember(
    workspaceId: string,
    caller: TeamCallerContext,
    memberUid: string,
    patch: { status?: 'active' | 'suspended' | 'revoked'; customRoleId?: string | null },
    now = new Date()
  ): TeamMemberDirectoryEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    const isAdmin = this.isCompanyAdminCaller(state, caller);
    if (patch.status !== undefined) {
      this.assertAdminOrPermission(
        state,
        caller,
        'suspend_team_members',
        'Forbidden: "Suspend and Reactivate Team Members" permission is required.'
      );
    }
    if (patch.customRoleId !== undefined) {
      this.assertAdminOrPermission(
        state,
        caller,
        'manage_custom_roles',
        'Forbidden: "Create and Manage Custom Roles" permission is required to assign roles.'
      );
    }
    if (patch.status === undefined && patch.customRoleId === undefined && !isAdmin) {
      this.assertCompanyAdmin(state, caller);
    }

    const member = state.members.get(memberUid);
    if (!member) {
      throw new BillingHttpError(404, 'Team member not found in this workspace.');
    }
    if (!isAdmin && member.systemRole === 'company_admin') {
      throw new BillingHttpError(
        403,
        'Forbidden: delegated permissions cannot modify Company Admin accounts.'
      );
    }
    if (memberUid === state.workspace.ownerId && patch.status && patch.status !== 'active') {
      throw new BillingHttpError(400, 'Cannot suspend or remove the Company Owner.');
    }
    if (patch.customRoleId !== undefined) {
      if (patch.customRoleId !== null) {
        const customRole = state.customRoles.get(patch.customRoleId);
        if (!customRole || customRole.companyId !== workspaceId) {
          throw new BillingHttpError(400, 'Invalid custom role ID for this company.');
        }
        if (!isAdmin) {
          const callerRole = this.getCallerAssignedRole(state, caller);
          const callerPermSet = new Set(callerRole?.permissions || []);
          if (customRole.permissions.some((p) => !callerPermSet.has(p))) {
            throw new BillingHttpError(
              403,
              'Forbidden: cannot assign a custom role granting permissions you do not hold.'
            );
          }
        }
      }
      member.customRoleId = patch.customRoleId;
    }
    if (patch.status) {
      member.status = patch.status;
    }
    member.updatedAt = now.toISOString();
    return {
      ...member,
      customRoleName: member.customRoleId
        ? state.customRoles.get(member.customRoleId)?.name ?? null
        : null,
    };
  }

  public emergencySuspendMember(
    workspaceId: string,
    caller: TeamCallerContext,
    memberUid: string,
    input: {
      operationId: string;
      reason: string;
      replacementUid?: string | null;
    },
    now = new Date()
  ): TeamMemberDirectoryEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCompanyAdmin(state, caller);

    const member = state.members.get(memberUid);
    if (!member) {
      throw new BillingHttpError(404, 'Team member not found in this workspace.');
    }
    if (memberUid === state.workspace.ownerId) {
      throw new BillingHttpError(400, 'Cannot suspend the Company Owner.');
    }
    const cleanReason = sanitizeExternalText(input.reason, 500);
    if (cleanReason.length < 3) {
      throw new BillingHttpError(400, 'A written reason (at least 3 characters) is required for emergency suspension.');
    }
    const cleanOpId = sanitizeExternalText(input.operationId, 128);
    if (cleanOpId.length < 4) {
      throw new BillingHttpError(400, 'A valid operationId is required for emergency suspension.');
    }
    const cleanReplacementUid = input.replacementUid?.trim() || null;
    if (cleanReplacementUid && cleanReplacementUid === memberUid) {
      throw new BillingHttpError(400, 'Departing employee and replacement owner must be different.');
    }

    const alreadyPending = Boolean(
      member.status === 'suspended' &&
        member.handoverPending === true &&
        typeof member.handoverOperationId === 'string' &&
        member.handoverOperationId.length > 0
    );
    const effectiveOpId = alreadyPending && member.handoverOperationId ? member.handoverOperationId : cleanOpId;
    const nowIso = now.toISOString();
    member.status = 'suspended';
    member.handoverPending = true;
    member.handoverOperationId = effectiveOpId;
    member.handoverStage = member.handoverStage || 'access_suspended';
    member.handoverReason = (alreadyPending && member.handoverReason) || cleanReason;
    member.handoverSuspendedAt = member.handoverSuspendedAt || nowIso;
    member.handoverSuspendedByUid = member.handoverSuspendedByUid || caller.uid;
    member.handoverReplacementUid = cleanReplacementUid ?? member.handoverReplacementUid ?? null;
    member.updatedAt = nowIso;

    return {
      ...member,
      customRoleName: member.customRoleId
        ? state.customRoles.get(member.customRoleId)?.name ?? null
        : null,
    };
  }

  public completeDepartureHandover(
    workspaceId: string,
    caller: TeamCallerContext,
    memberUid: string,
    input: {
      operationId: string;
      replacementUid?: string | null;
    },
    now = new Date()
  ): TeamMemberDirectoryEntry {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCompanyAdmin(state, caller);

    const member = state.members.get(memberUid);
    if (!member) {
      throw new BillingHttpError(404, 'Team member not found in this workspace.');
    }
    if (memberUid === state.workspace.ownerId) {
      throw new BillingHttpError(400, 'Cannot revoke the Company Owner.');
    }
    const nowIso = now.toISOString();
    member.status = 'revoked';
    member.handoverPending = false;
    member.handoverOperationId = sanitizeExternalText(input.operationId, 128);
    member.handoverStage = 'completed';
    member.handoverCrmVerified = true;
    if (input.replacementUid?.trim()) {
      member.handoverReplacementUid = input.replacementUid.trim();
    }
    member.handoverCompletedAt = member.handoverCompletedAt || nowIso;
    member.handoverCompletedByUid = member.handoverCompletedByUid || caller.uid;
    member.updatedAt = nowIso;

    return {
      ...member,
      customRoleName: member.customRoleId
        ? state.customRoles.get(member.customRoleId)?.name ?? null
        : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Company-Scoped Custom Roles (Strict Ceiling Below Company Owner & Operators)
  // ---------------------------------------------------------------------------

  public listCustomRoles(workspaceId: string, caller: TeamCallerContext): CompanyCustomRole[] {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    return Array.from(state.customRoles.values()).map((r) => ({ ...r }));
  }

  public createOrUpdateCustomRole(
    workspaceId: string,
    caller: TeamCallerContext,
    input: {
      id?: string;
      name: string;
      description?: string;
      permissions: string[];
    },
    now = new Date()
  ): CompanyCustomRole {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertAdminOrPermission(
      state,
      caller,
      'manage_custom_roles',
      'Forbidden: "Create and Manage Custom Roles" permission is required.'
    );

    const cleanName = sanitizeExternalText(input.name, 80);
    if (!cleanName) {
      throw new BillingHttpError(400, 'Role name is required.');
    }

    for (const perm of input.permissions) {
      if (CROSS_TENANT_FORBIDDEN_PERMISSIONS.has(perm)) {
        throw new BillingHttpError(
          403,
          `Permission "${perm}" is restricted to platform operations and cannot cross company boundaries.`
        );
      }
      if (!ALLOWED_CUSTOM_ROLE_PERMISSIONS.has(perm as CustomRolePermissionKey)) {
        throw new BillingHttpError(400, `Unsupported custom role permission "${perm}".`);
      }
    }

    const dedupPerms = normalizeCustomRolePermissions(input.permissions).permissions;
    if (!this.isCompanyAdminCaller(state, caller)) {
      const callerRole = this.getCallerAssignedRole(state, caller);
      const callerPermSet = new Set(callerRole?.permissions || []);
      for (const perm of dedupPerms) {
        if (!callerPermSet.has(perm)) {
          throw new BillingHttpError(
            403,
            `Forbidden: cannot grant "${perm}" because your role does not include it.`
          );
        }
      }
    }

    const roleId = input.id?.trim() || `role_${crypto.randomBytes(4).toString('hex')}`;
    const existing = state.customRoles.get(roleId);
    if (existing && existing.companyId !== workspaceId) {
      throw new BillingHttpError(403, 'Cross-company custom role modification forbidden.');
    }

    const role: CompanyCustomRole = {
      id: roleId,
      companyId: workspaceId,
      name: cleanName,
      description: sanitizeExternalText(input.description || '', 240),
      permissions: dedupPerms,
      createdByUid: existing?.createdByUid || caller.uid,
      createdAt: existing?.createdAt || now.toISOString(),
      updatedAt: now.toISOString(),
    };
    state.customRoles.set(roleId, role);
    return { ...role };
  }

  public deleteCustomRole(
    workspaceId: string,
    caller: TeamCallerContext,
    roleId: string
  ): { deleted: boolean } {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertAdminOrPermission(
      state,
      caller,
      'manage_custom_roles',
      'Forbidden: "Create and Manage Custom Roles" permission is required.'
    );
    const existing = state.customRoles.get(roleId);
    if (!existing) return { deleted: false };
    if (existing.companyId !== workspaceId) {
      throw new BillingHttpError(403, 'Cross-company custom role deletion forbidden.');
    }
    state.customRoles.delete(roleId);
    for (const m of state.members.values()) {
      if (m.customRoleId === roleId) {
        m.customRoleId = null;
      }
    }
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // Scoped Record Sharing (Encrypted Non-Firestore Staging + Private Data Isolation)
  // ---------------------------------------------------------------------------

  public async createScopedShares(
    workspaceId: string,
    caller: TeamCallerContext,
    input: {
      entityType: 'contact' | 'deal' | 'company';
      entityId: string;
      entityLabel: string;
      scope: 'single' | 'selected' | 'all';
      permission?: SharePermissionLevel;
      recipientUids?: string[];
      shareFields?: string[];
      recordPayload: Record<string, unknown>;
    },
    now = new Date()
  ): Promise<ScopedShareCoordination[]> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    const callerRole = this.getCallerAssignedRole(state, caller);
    if (!this.isCompanyAdminCaller(state, caller) && callerRole && !callerRole.permissions.includes('share_records')) {
      throw new BillingHttpError(
        403,
        'Forbidden: your assigned custom role does not include "Share Records".'
      );
    }
    if (caller.role === 'company_staff' && state.teamSettings.allowMemberShares === false) {
      throw new BillingHttpError(
        403,
        'Record sharing is disabled for staff members by workspace settings.'
      );
    }

    const activeMembers = Array.from(state.members.values()).filter(
      (m) => m.status === 'active' && m.uid !== caller.uid
    );

    let targets: TeamMemberDirectoryEntry[] = [];
    if (input.scope === 'all') {
      targets = activeMembers;
    } else {
      const requested = new Set(input.recipientUids || []);
      targets = activeMembers.filter((m) => requested.has(m.uid));
      if (input.scope === 'single' && targets.length > 1) {
        targets = [targets[0]];
      }
    }

    if (targets.length === 0) {
      throw new BillingHttpError(400, 'Select at least one active teammate to share with.');
    }

    // Strict private-workspace isolation: strip private notes and sensitive/prototype-pollution keys
    const forbiddenShareKeys = new Set([
      '__proto__',
      'constructor',
      'prototype',
      'privateWorkspaceNotes',
      'internalOwnerOnlyNotes',
      'privateNotes',
      'password',
      'token',
      'secret',
      'apiKey',
      'accessToken',
      'refreshToken',
    ]);
    const permission: SharePermissionLevel = input.permission === 'view' ? 'view' : 'edit';
    const defaultFields =
      input.entityType === 'company'
        ? ['id', 'ownerId', 'ownerName', 'name', 'domain', 'industry', 'size', 'annualRevenue', 'phone', 'city', 'country', 'accountType', 'notes', 'sharedWithUids', 'collaborators']
        : input.entityType === 'contact'
          ? ['id', 'ownerId', 'ownerName', 'firstName', 'lastName', 'email', 'phone', 'jobTitle', 'companyId', 'companyName', 'lifecycleStage', 'leadStatus', 'leadScore', 'source', 'tags', 'notes', 'lastContactedAt', 'sharedWithUids', 'collaborators']
          : ['id', 'ownerId', 'ownerName', 'pipelineId', 'title', 'companyId', 'companyName', 'contactId', 'contactName', 'value', 'currencyCode', 'stage', 'probability', 'status', 'priority', 'expectedCloseDate', 'source', 'notes', 'sharedWithUids', 'collaborators'];
    const allowedFields = (input.shareFields && input.shareFields.length > 0
      ? Array.from(new Set(['id', 'ownerId', 'ownerName', ...input.shareFields]))
      : defaultFields
    ).filter((f) => !forbiddenShareKeys.has(f));

    const filteredRecord: Record<string, unknown> = { id: input.entityId };
    for (const key of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(input.recordPayload, key)) {
        filteredRecord[key] = input.recordPayload[key];
      }
    }
    if (!filteredRecord.ownerId && typeof input.recordPayload.ownerId === 'string') {
      filteredRecord.ownerId = input.recordPayload.ownerId;
    }
    if (!filteredRecord.ownerName && typeof input.recordPayload.ownerName === 'string') {
      filteredRecord.ownerName = input.recordPayload.ownerName;
    }
    const payloadSha256 = computeSha256Hex(JSON.stringify(filteredRecord));
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const created: ScopedShareCoordination[] = [];
    for (const recipient of targets) {
      const shareId = `shr_${now.getTime()}_${crypto.randomBytes(4).toString('hex')}`;
      await this.spool.stageTransferPayload({
        transferId: shareId,
        workspaceId,
        senderUid: caller.uid,
        recipientUid: recipient.uid,
        entityType: input.entityType,
        entityId: input.entityId,
        payloadSha256,
        record: filteredRecord,
        stagedAt: now.toISOString(),
      });

      const coord: ScopedShareCoordination = {
        id: shareId,
        workspaceId,
        companyId: workspaceId,
        entityType: input.entityType,
        entityId: input.entityId,
        entityLabel: sanitizeExternalText(input.entityLabel, 160) || input.entityId,
        senderUid: caller.uid,
        senderEmail: caller.email.toLowerCase(),
        recipientUid: recipient.uid,
        recipientEmail: recipient.email.toLowerCase(),
        scope: input.scope,
        permission,
        shareFields: allowedFields,
        previewSummary: sanitizeExternalText(
          `${input.entityType.toUpperCase()}: ${input.entityLabel} (${permission === 'view' ? 'View only' : 'Can edit'})`,
          200
        ),
        payloadSha256,
        status: 'pending',
        expiresAt,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      state.shares.set(shareId, coord);
      created.push({ ...coord });
    }
    return created;
  }

  public listScopedShares(
    workspaceId: string,
    caller: TeamCallerContext
  ): ScopedShareCoordination[] {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    const out: ScopedShareCoordination[] = [];
    for (const share of state.shares.values()) {
      // Only sender, recipient, or company_admin governance view sees coordination metadata (not other reps' private workspace payloads)
      if (
        share.senderUid === caller.uid ||
        share.recipientUid === caller.uid ||
        caller.role === 'company_admin' ||
        caller.isMaster
      ) {
        out.push({ ...share });
      }
    }
    return out;
  }

  public async actOnScopedShare(
    workspaceId: string,
    caller: TeamCallerContext,
    shareId: string,
    action: 'accept' | 'reject' | 'revoke' | 'preview' | 'update_permission',
    now = new Date(),
    permissionOverride?: SharePermissionLevel
  ): Promise<{ coordination: ScopedShareCoordination; record?: Record<string, unknown> }> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    const share = state.shares.get(shareId);
    if (!share) {
      throw new BillingHttpError(404, 'Shared record coordination entry not found.');
    }

    if (action === 'preview' || action === 'accept' || action === 'reject') {
      if (share.recipientUid !== caller.uid) {
        throw new BillingHttpError(
          403,
          'Forbidden: only the designated recipient may preview, accept, or reject this share.'
        );
      }
      if (action === 'accept') {
        const callerRole = this.getCallerAssignedRole(state, caller);
        if (
          !this.isCompanyAdminCaller(state, caller) &&
          callerRole &&
          !callerRole.permissions.includes('accept_assignments')
        ) {
          throw new BillingHttpError(
            403,
            'Forbidden: your assigned custom role does not include "Accept Assignments".'
          );
        }
      }
    }
    if (action === 'revoke' || action === 'update_permission') {
      if (share.senderUid !== caller.uid && caller.role !== 'company_admin' && !caller.isMaster) {
        throw new BillingHttpError(
          403,
          'Forbidden: only the sender or Company Admin may manage this share.'
        );
      }
    }

    if (action === 'preview') {
      try {
        const staged = await this.spool.readStagedTransfer(workspaceId, shareId, caller.uid);
        return { coordination: { ...share }, record: staged.payload.record };
      } catch (err) {
        if (err instanceof SpoolError) {
          throw new BillingHttpError(err.status, err.message);
        }
        throw err;
      }
    }

    if (action === 'update_permission') {
      if (share.status !== 'pending' && share.status !== 'accepted') {
        throw new BillingHttpError(409, `Cannot update permission on a ${share.status} share.`);
      }
      const nextPerm: SharePermissionLevel = permissionOverride === 'view' ? 'view' : 'edit';
      share.permission = nextPerm;
      share.previewSummary = sanitizeExternalText(
        `${share.entityType.toUpperCase()}: ${share.entityLabel} (${nextPerm === 'view' ? 'View only' : 'Can edit'})`,
        200
      );
      share.updatedAt = now.toISOString();
      return { coordination: { ...share } };
    }

    if (action === 'revoke') {
      if (share.status !== 'pending' && share.status !== 'accepted') {
        throw new BillingHttpError(409, `Share is already in state "${share.status}".`);
      }
      if (share.status === 'pending') {
        try {
          await this.spool.ackAndDeleteTransfer(workspaceId, shareId);
        } catch {
          // Staged payload may already be expired or removed; still revoke coordination record.
        }
      }
      share.status = 'revoked';
      share.updatedAt = now.toISOString();
      return { coordination: { ...share } };
    }

    if (share.status !== 'pending') {
      throw new BillingHttpError(409, `Share is already in state "${share.status}".`);
    }

    if (action === 'accept') {
      const staged = await this.spool.readStagedTransfer(workspaceId, shareId, caller.uid);
      await this.spool.ackAndDeleteTransfer(workspaceId, shareId, share.payloadSha256);
      share.status = 'accepted';
      share.updatedAt = now.toISOString();
      return { coordination: { ...share }, record: staged.payload.record };
    }

    await this.spool.ackAndDeleteTransfer(workspaceId, shareId);
    share.status = 'rejected';
    share.updatedAt = now.toISOString();
    return { coordination: { ...share } };
  }

  // ---------------------------------------------------------------------------
  // Lead Assignment & Optional Owner-Enabled Round-Robin
  // ---------------------------------------------------------------------------

  public getAssignmentSettings(
    workspaceId: string,
    caller: TeamCallerContext
  ): { roundRobinEnabled: boolean; roundRobinCursor: number; assignments: LeadAssignmentRecord[] } {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    return {
      roundRobinEnabled: state.roundRobinEnabled,
      roundRobinCursor: state.roundRobinCursor,
      assignments: Array.from(state.assignments.values()).map((a) => ({ ...a })),
    };
  }

  public setRoundRobinEnabled(
    workspaceId: string,
    caller: TeamCallerContext,
    enabled: boolean
  ): { roundRobinEnabled: boolean } {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCompanyAdmin(state, caller);
    state.roundRobinEnabled = Boolean(enabled);
    return { roundRobinEnabled: state.roundRobinEnabled };
  }

  public assignLead(
    workspaceId: string,
    caller: TeamCallerContext,
    input: {
      leadId: string;
      leadName: string;
      leadEmail: string;
      source?: string;
      mode: 'manual' | 'manager_selected' | 'round_robin';
      assigneeUid?: string;
    },
    now = new Date()
  ): LeadAssignmentRecord {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    const activePool = Array.from(state.members.values()).filter((m) => m.status === 'active');
    if (activePool.length === 0) {
      throw new BillingHttpError(400, 'No active team members available for assignment.');
    }

    let targetMember: TeamMemberDirectoryEntry | undefined;
    if (input.mode === 'round_robin') {
      if (!state.roundRobinEnabled) {
        throw new BillingHttpError(
          403,
          'Round-Robin assignment is disabled. Company Owner must enable it in Lead & Deal Collaboration.'
        );
      }
      const idx = state.roundRobinCursor % activePool.length;
      targetMember = activePool[idx];
      state.roundRobinCursor = (state.roundRobinCursor + 1) % activePool.length;
    } else {
      if (input.mode === 'manager_selected') {
        this.assertAdminOrPermission(
          state,
          caller,
          'assign_leads',
          'Only Company Admin or a member with "Assign and Route Inbound Leads" may assign leads to teammates.'
        );
      }
      const uid = input.assigneeUid || caller.uid;
      targetMember = activePool.find((m) => m.uid === uid);
      if (!targetMember) {
        throw new BillingHttpError(400, 'Selected assignee is not an active workspace member.');
      }
    }

    const id = `asg_${sanitizeExternalText(input.leadId, 64).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const record: LeadAssignmentRecord = {
      id,
      workspaceId,
      companyId: workspaceId,
      leadId: sanitizeExternalText(input.leadId, 128),
      leadName: sanitizeExternalText(input.leadName, 160),
      leadEmail: sanitizeExternalText(input.leadEmail, 200).toLowerCase(),
      source: sanitizeExternalText(input.source || 'Inbound Form', 80),
      mode: input.mode,
      assignedToUid: targetMember.uid,
      assignedToEmail: targetMember.email,
      assignedByUid: caller.uid,
      status: 'assigned',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    state.assignments.set(id, record);
    return { ...record };
  }

  // ---------------------------------------------------------------------------
  // Recoverable Ownership Transfers (Multi-Stage + SHA-256 Destination ACK)
  // ---------------------------------------------------------------------------

  public listTransfers(
    workspaceId: string,
    caller: TeamCallerContext
  ): OwnershipTransferCoordination[] {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    return Array.from(state.transfers.values())
      .filter(
        (t) =>
          t.previousOwnerUid === caller.uid ||
          t.newOwnerUid === caller.uid ||
          caller.role === 'company_admin' ||
          caller.isMaster
      )
      .map((t) => ({ ...t }));
  }

  public async initiateOwnershipTransfer(
    workspaceId: string,
    caller: TeamCallerContext,
    input: {
      entityType: 'contact' | 'deal' | 'company';
      entityId: string;
      entityLabel: string;
      originalOwnerUid?: string;
      newOwnerUid: string;
      operationId?: string;
      recordPayload: Record<string, unknown>;
    },
    now = new Date()
  ): Promise<OwnershipTransferCoordination> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    if (caller.role === 'company_staff' && state.teamSettings.allowMemberTransfers === false) {
      throw new BillingHttpError(
        403,
        'Ownership transfers are disabled for staff members by workspace settings.'
      );
    }

    const recordOwnerUid =
      typeof input.recordPayload.ownerId === 'string' && input.recordPayload.ownerId.trim()
        ? input.recordPayload.ownerId.trim()
        : caller.uid;
    const isAdminOrMaster = this.isCompanyAdminCaller(state, caller);
    const callerRole = this.getCallerAssignedRole(state, caller);
    const hasTransferPermission = Boolean(callerRole?.permissions?.includes('transfer_records'));
    // Transfer Record Ownership is strictly separate from Share Records.
    if (!isAdminOrMaster && callerRole && !hasTransferPermission) {
      throw new BillingHttpError(
        403,
        'Forbidden: your assigned custom role does not include "Transfer Record Ownership".'
      );
    }
    if (!isAdminOrMaster && recordOwnerUid !== caller.uid && !hasTransferPermission) {
      throw new BillingHttpError(
        403,
        'Only the record owner, a Company Admin, or a member with transfer permission can transfer ownership.'
      );
    }

    const targetMember = state.members.get(input.newOwnerUid);
    if (!targetMember || targetMember.status !== 'active') {
      throw new BillingHttpError(400, 'Destination owner must be an active member of this company.');
    }
    if (input.newOwnerUid === recordOwnerUid && input.newOwnerUid === caller.uid) {
      throw new BillingHttpError(400, 'Cannot transfer ownership to yourself.');
    }

    // Idempotent retry by operationId
    if (input.operationId) {
      for (const existing of state.transfers.values()) {
        if (
          existing.operationId === input.operationId &&
          existing.entityId === input.entityId &&
          existing.newOwnerUid === input.newOwnerUid
        ) {
          return { ...existing };
        }
      }
    }

    // Prevent duplicate concurrent active transfer for same record
    for (const existing of state.transfers.values()) {
      if (
        existing.entityId === input.entityId &&
        (existing.status === 'initiated' ||
          existing.status === 'staged' ||
          existing.status === 'awaiting_destination_ack' ||
          existing.status === 'destination_verified')
      ) {
        throw new BillingHttpError(
          409,
          `An active ownership transfer (${existing.id}) is already in progress for record ${input.entityId}.`
        );
      }
    }

    const transferId = `txf_${now.getTime()}_${crypto.randomBytes(4).toString('hex')}`;
    const operationId =
      input.operationId && input.operationId.trim()
        ? sanitizeExternalText(input.operationId.trim(), 120)
        : `op_${transferId}`;
    const prevOwnerMember = state.members.get(recordOwnerUid);
    const previousOwnerName =
      prevOwnerMember?.displayName ||
      (typeof input.recordPayload.ownerName === 'string' && input.recordPayload.ownerName.trim()
        ? input.recordPayload.ownerName.trim()
        : caller.displayName || caller.email.split('@')[0]);
    const previousOwnerEmail = prevOwnerMember?.email || caller.email.toLowerCase();

    const existingCollabs = Array.isArray(input.recordPayload.collaborators)
      ? (input.recordPayload.collaborators as Array<Record<string, unknown>>).filter(
          (c) => c && typeof c.uid === 'string' && c.uid !== input.newOwnerUid
        )
      : [];
    const hasPrevOwnerCollab = existingCollabs.some((c) => c.uid === recordOwnerUid);
    const nextCollaborators = hasPrevOwnerCollab
      ? existingCollabs.map((c) =>
          c.uid === recordOwnerUid
            ? {
                ...c,
                permission: 'view' as const,
                grantedByUid: caller.uid,
                grantedAt: now.toISOString(),
              }
            : c
        )
      : [
          ...existingCollabs,
          {
            uid: recordOwnerUid,
            email: previousOwnerEmail,
            displayName: previousOwnerName,
            permission: 'view' as const,
            grantedByUid: caller.uid,
            grantedAt: now.toISOString(),
          },
        ];
    const existingSharedUids = Array.isArray(input.recordPayload.sharedWithUids)
      ? (input.recordPayload.sharedWithUids as string[]).filter((u) => u && u !== input.newOwnerUid)
      : [];
    const nextSharedWithUids = Array.from(new Set([...existingSharedUids, recordOwnerUid]));

    const existingHistory = Array.isArray(input.recordPayload.ownershipHistory)
      ? (input.recordPayload.ownershipHistory as Array<Record<string, unknown>>)
      : [];
    const nextHistory = [
      ...existingHistory,
      {
        id: `own_${transferId}`,
        previousOwnerUid: recordOwnerUid,
        previousOwnerName,
        newOwnerUid: input.newOwnerUid,
        newOwnerName: targetMember.displayName,
        actorUid: caller.uid,
        actorName: caller.displayName || caller.email.split('@')[0],
        operationId,
        timestamp: now.toISOString(),
        note: 'Previous owner retained with View only access.',
      },
    ];

    const originalOwnerId =
      input.originalOwnerUid ||
      (typeof input.recordPayload.originalOwnerId === 'string' && input.recordPayload.originalOwnerId) ||
      recordOwnerUid;
    const transferRecord = {
      ...input.recordPayload,
      id: input.entityId,
      originalOwnerId,
      sourceWorkspaceId:
        typeof input.recordPayload.sourceWorkspaceId === 'string' && input.recordPayload.sourceWorkspaceId
          ? input.recordPayload.sourceWorkspaceId
          : workspaceId,
      previousOwnerId: recordOwnerUid,
      ownerId: input.newOwnerUid,
      ownerName: targetMember.displayName,
      sharedWithUids: nextSharedWithUids,
      collaborators: nextCollaborators,
      ownershipHistory: nextHistory,
    };
    const stagedSha256 = computeSha256Hex(JSON.stringify(transferRecord));
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

    await this.spool.stageTransferPayload({
      transferId,
      workspaceId,
      senderUid: caller.uid,
      recipientUid: input.newOwnerUid,
      entityType: input.entityType,
      entityId: input.entityId,
      payloadSha256: stagedSha256,
      record: transferRecord,
      stagedAt: now.toISOString(),
    });

    const coord: OwnershipTransferCoordination = {
      id: transferId,
      operationId,
      workspaceId,
      companyId: workspaceId,
      entityType: input.entityType,
      entityId: input.entityId,
      entityLabel: sanitizeExternalText(input.entityLabel, 160) || input.entityId,
      originalOwnerUid: originalOwnerId,
      previousOwnerUid: recordOwnerUid,
      previousOwnerName,
      newOwnerUid: input.newOwnerUid,
      newOwnerEmail: targetMember.email,
      newOwnerName: targetMember.displayName,
      previousOwnerRetainedPermission: 'view',
      initiatedByUid: caller.uid,
      status: 'awaiting_destination_ack',
      stagedSha256,
      destinationReadBackVerified: false,
      expiresAt,
      completedAt: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    state.transfers.set(transferId, coord);
    return { ...coord };
  }

  public async pullStagedTransferForDestination(
    workspaceId: string,
    caller: TeamCallerContext,
    transferId: string
  ): Promise<{ coordination: OwnershipTransferCoordination; record: Record<string, unknown> }> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    const coord = state.transfers.get(transferId);
    if (!coord) {
      throw new BillingHttpError(404, 'Transfer record not found.');
    }
    if (coord.newOwnerUid !== caller.uid && caller.role !== 'company_admin' && !caller.isMaster) {
      throw new BillingHttpError(403, 'Forbidden: only the destination owner may pull staged payload.');
    }
    const staged = await this.spool.readStagedTransfer(workspaceId, transferId, caller.uid);
    return { coordination: { ...coord }, record: staged.payload.record };
  }

  public async verifyAndCommitTransfer(
    workspaceId: string,
    caller: TeamCallerContext,
    transferId: string,
    input: {
      destinationChecksumSha256: string;
      operationId?: string;
      readBackVerified?: boolean;
      simulateFailureReason?: string;
    },
    now = new Date()
  ): Promise<OwnershipTransferCoordination> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    const coord = state.transfers.get(transferId);
    if (!coord) {
      throw new BillingHttpError(404, 'Transfer coordination entry not found.');
    }
    if (coord.newOwnerUid !== caller.uid && !caller.isMaster) {
      throw new BillingHttpError(
        403,
        'Only the destination owner workspace can attest BYOS receipt and commit this transfer.'
      );
    }

    // Re-check destination member is still active (reject revoked-mid-transfer)
    const destMember = state.members.get(coord.newOwnerUid);
    if (destMember && destMember.status !== 'active') {
      throw new BillingHttpError(
        403,
        'Destination member access has been revoked. Transfer remains pending and cannot be committed.'
      );
    }

    // Idempotent retry: if already completed, return the completed record cleanly
    if (coord.status === 'completed') {
      return { ...coord };
    }

    if (
      coord.status !== 'awaiting_destination_ack' &&
      coord.status !== 'staged' &&
      coord.status !== 'destination_verified'
    ) {
      throw new BillingHttpError(
        409,
        `Transfer cannot be committed from status "${coord.status}".`
      );
    }

    if (input.simulateFailureReason) {
      coord.status = 'failed';
      coord.failureReason = sanitizeExternalText(input.simulateFailureReason, 240);
      coord.updatedAt = now.toISOString();
      return { ...coord };
    }

    if (input.readBackVerified === false) {
      coord.failureReason =
        'Destination storage read-back verification did not succeed. Transfer remains pending.';
      coord.updatedAt = now.toISOString();
      throw new BillingHttpError(409, coord.failureReason);
    }

    if (input.destinationChecksumSha256.trim().toLowerCase() !== coord.stagedSha256.toLowerCase()) {
      coord.status = 'failed';
      coord.destinationVerifiedSha256 = input.destinationChecksumSha256.trim();
      coord.failureReason =
        'Destination BYOS SHA-256 verification failed. Source record preserved intact.';
      coord.updatedAt = now.toISOString();
      throw new BillingHttpError(409, coord.failureReason);
    }

    coord.destinationVerifiedSha256 = input.destinationChecksumSha256.trim();
    coord.destinationReadBackVerified = true;
    coord.status = 'destination_verified';
    try {
      await this.spool.ackAndDeleteTransfer(workspaceId, transferId, coord.stagedSha256);
    } catch {
      // If a concurrent retry already deleted the spool entry after matching checksum, proceed idempotently
    }
    coord.status = 'completed';
    coord.previousOwnerRetainedPermission = 'view';
    coord.failureReason = null;
    coord.completedAt = now.toISOString();
    coord.updatedAt = now.toISOString();
    return { ...coord };
  }

  public async cancelTransfer(
    workspaceId: string,
    caller: TeamCallerContext,
    transferId: string,
    now = new Date()
  ): Promise<OwnershipTransferCoordination> {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    const coord = state.transfers.get(transferId);
    if (!coord) {
      throw new BillingHttpError(404, 'Transfer not found.');
    }
    if (
      coord.previousOwnerUid !== caller.uid &&
      coord.newOwnerUid !== caller.uid &&
      caller.role !== 'company_admin' &&
      !caller.isMaster
    ) {
      throw new BillingHttpError(403, 'Forbidden: cannot cancel another member transfer.');
    }
    if (coord.status === 'completed') {
      throw new BillingHttpError(409, 'Completed transfers cannot be cancelled.');
    }
    await this.spool.ackAndDeleteTransfer(workspaceId, transferId);
    coord.status = 'cancelled';
    coord.updatedAt = now.toISOString();
    return { ...coord };
  }

  // ---------------------------------------------------------------------------
  // Verifiable Aggregate Performance & Revenue Attribution (Zero Private Leaks)
  // ---------------------------------------------------------------------------

  public recordMemberAttestation(
    workspaceId: string,
    caller: TeamCallerContext,
    metrics: {
      closedWonValue: number;
      closedWonCount: number;
      openPipelineValue: number;
      openDealsCount: number;
      contactsCount: number;
      activitiesCompletedCount: number;
    },
    now = new Date()
  ): MemberRevenueAttestation {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);
    const member = state.members.get(caller.uid);
    const att: MemberRevenueAttestation = {
      uid: caller.uid,
      displayName: member?.displayName || caller.displayName || caller.email.split('@')[0],
      email: caller.email.toLowerCase(),
      workspaceId,
      attributionRule: 'Closed-Won Deal Value',
      closedWonValue: Math.max(0, Number(metrics.closedWonValue) || 0),
      closedWonCount: Math.max(0, Math.floor(Number(metrics.closedWonCount) || 0)),
      openPipelineValue: Math.max(0, Number(metrics.openPipelineValue) || 0),
      openDealsCount: Math.max(0, Math.floor(Number(metrics.openDealsCount) || 0)),
      contactsCount: Math.max(0, Math.floor(Number(metrics.contactsCount) || 0)),
      activitiesCompletedCount: Math.max(
        0,
        Math.floor(Number(metrics.activitiesCompletedCount) || 0)
      ),
      updatedAt: now.toISOString(),
    };
    state.attestations.set(caller.uid, att);
    return { ...att };
  }

  public getTeamPerformanceSummary(
    workspaceId: string,
    caller: TeamCallerContext
  ): {
    attributionRule: 'Closed-Won Deal Value';
    totalClosedWonValue: number;
    totalOpenPipelineValue: number;
    totalClosedWonDeals: number;
    revenueRedacted?: boolean;
    members: MemberRevenueAttestation[];
  } {
    const state = this.getOrSeedWorkspace(workspaceId);
    this.assertCanReadWorkspace(state, caller);

    const isAdmin = this.isCompanyAdminCaller(state, caller);
    const callerRole = this.getCallerAssignedRole(state, caller);
    const canViewTeam = isAdmin || (callerRole ? callerRole.permissions.includes('view_team_performance') : true);
    const canViewCompanyRevenue = isAdmin || Boolean(callerRole?.permissions.includes('view_company_revenue'));

    const allMembers = Array.from(state.attestations.values())
      .map((a) => ({ ...a }))
      .sort((a, b) => b.closedWonValue - a.closedWonValue);

    const members = canViewTeam ? allMembers : allMembers.filter((m) => m.uid === caller.uid);

    let totalClosedWonValue = 0;
    let totalOpenPipelineValue = 0;
    let totalClosedWonDeals = 0;
    for (const m of members) {
      totalClosedWonValue += m.closedWonValue;
      totalOpenPipelineValue += m.openPipelineValue;
      totalClosedWonDeals += m.closedWonCount;
    }

    if (!canViewCompanyRevenue) {
      return {
        attributionRule: 'Closed-Won Deal Value',
        totalClosedWonValue: 0,
        totalOpenPipelineValue: 0,
        totalClosedWonDeals,
        revenueRedacted: true,
        members,
      };
    }

    return {
      attributionRule: 'Closed-Won Deal Value',
      totalClosedWonValue,
      totalOpenPipelineValue,
      totalClosedWonDeals,
      members,
    };
  }
}

export const defaultTeamHubService = new TeamHubService();
