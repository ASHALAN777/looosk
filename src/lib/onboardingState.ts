export type AuthoritativeOnboardingState =
  | 'email_verification_required'
  | 'admin_onboarding_required'
  | 'admin_onboarding_in_progress'
  | 'admin_active'
  | 'invited_staff_pending'
  | 'staff_provisioning_in_progress'
  | 'staff_provisioning_failed'
  | 'staff_active'
  | 'suspended'
  | 'invite_invalid_or_expired'
  | 'byos_disconnected'
  | 'byos_repair_required';

export type StaffProvisioningStepId =
  | 'verify_root'
  | 'resolve_member_folder'
  | 'persist_mapping'
  | 'verify_mapping'
  | 'completed';

export interface StaffProvisioningStepDefinition {
  id: StaffProvisioningStepId;
  label: string;
  description: string;
}

export const STAFF_PROVISIONING_STEPS: StaffProvisioningStepDefinition[] = [
  {
    id: 'verify_root',
    label: 'Verify workspace root',
    description: 'Confirming the Admin workspace canonical Veylo CRM folder ID.',
  },
  {
    id: 'resolve_member_folder',
    label: 'Provision your folder',
    description: 'Creating or reusing your personal UID folder directly under Veylo CRM.',
  },
  {
    id: 'persist_mapping',
    label: 'Save folder mapping',
    description: 'Recording your Google Drive folder ID against your workspace account.',
  },
  {
    id: 'verify_mapping',
    label: 'Verify ownership & access',
    description: 'Checking parent folder, Drive account, MIME type, and mapping integrity.',
  },
  {
    id: 'completed',
    label: 'Workspace ready',
    description: 'Your CRM workspace access is active.',
  },
];

export interface AuthoritativeOnboardingStateResponse {
  ok: true;
  uid: string;
  email: string;
  emailVerified: boolean;
  state: AuthoritativeOnboardingState;
  role: 'master_admin' | 'company_admin' | 'company_staff' | 'none';
  workspaceId: string | null;
  workspaceName: string | null;
  byos: {
    status: 'connected' | 'disconnected' | 'needs_reconnect';
    verificationStatus: 'verified' | 'unverified' | 'repair_required';
    hierarchyMode: 'two_level' | 'legacy_three_level';
    rootFolderId: string | null;
    memberFolderId: string | null;
    repairReason: string | null;
  };
  pendingInvite: {
    workspaceId: string;
    workspaceName: string;
    code: string;
    status: 'pending' | 'expired' | 'invalid' | 'revoked';
    expiresAtIso: string | null;
  } | null;
  staffProvisioning: {
    status: 'not_started' | 'in_progress' | 'completed' | 'failed';
    lastCheckpoint: StaffProvisioningStepId | null;
    lastError: string | null;
    canRetry: boolean;
  };
  routeTarget:
    | 'verify_email'
    | 'admin_onboarding'
    | 'staff_onboarding'
    | 'crm_dashboard'
    | 'byos_setup'
    | 'byos_repair'
    | 'blocked_suspended'
    | 'blocked_invite';
}

export interface OnboardingResolutionInput {
  uid: string;
  email: string;
  emailVerified: boolean;
  suspended?: boolean;
  role: 'master_admin' | 'company_admin' | 'company_staff' | 'none';
  workspaceId: string | null;
  workspaceName: string | null;
  adminOnboardingCompleted?: boolean;
  adminOnboardingInProgress?: boolean;
  byosStatus?: 'connected' | 'disconnected' | 'needs_reconnect';
  byosVerificationStatus?: 'verified' | 'unverified' | 'repair_required';
  byosHierarchyMode?: 'two_level' | 'legacy_three_level';
  rootFolderId?: string | null;
  memberFolderId?: string | null;
  repairReason?: string | null;
  pendingInvite?: AuthoritativeOnboardingStateResponse['pendingInvite'];
  staffProvisioningStatus?: 'not_started' | 'in_progress' | 'completed' | 'failed';
  staffLastCheckpoint?: StaffProvisioningStepId | null;
  staffLastError?: string | null;
  hasActiveMemberAccess?: boolean;
}

/**
 * Pure authoritative state & routing resolver shared between Express API and React UI.
 * Enforces:
 * - Unverified email always blocks dashboard entry.
 * - Suspended accounts/workspaces always block dashboard entry.
 * - Invited Staff NEVER enter Admin onboarding, Drive connection, or billing.
 * - Staff access is only `staff_active` once their canonical Drive folder mapping is verified.
 * - `repair_required` blocks silent recreation and routes explicitly to repair guidance.
 */
export function resolveAuthoritativeOnboardingState(
  input: OnboardingResolutionInput
): AuthoritativeOnboardingStateResponse {
  const byosStatus = input.byosStatus ?? 'disconnected';
  const byosVerificationStatus = input.byosVerificationStatus ?? 'unverified';
  const byosHierarchyMode = input.byosHierarchyMode ?? 'two_level';
  const rootFolderId = input.rootFolderId ?? null;
  const memberFolderId = input.memberFolderId ?? null;
  const repairReason = input.repairReason ?? null;
  const staffStatus = input.staffProvisioningStatus ?? 'not_started';
  const staffCheckpoint = input.staffLastCheckpoint ?? null;
  const staffError = input.staffLastError ?? null;

  const base = {
    ok: true as const,
    uid: input.uid,
    email: input.email,
    emailVerified: input.emailVerified,
    role: input.role,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    byos: {
      status: byosStatus,
      verificationStatus: byosVerificationStatus,
      hierarchyMode: byosHierarchyMode,
      rootFolderId,
      memberFolderId,
      repairReason,
    },
    pendingInvite: input.pendingInvite ?? null,
    staffProvisioning: {
      status: staffStatus,
      lastCheckpoint: staffCheckpoint,
      lastError: staffError,
      canRetry: staffStatus === 'failed' || staffStatus === 'not_started',
    },
  };

  if (input.suspended) {
    return { ...base, state: 'suspended', routeTarget: 'blocked_suspended' };
  }

  if (!input.emailVerified) {
    return { ...base, state: 'email_verification_required', routeTarget: 'verify_email' };
  }

  if (input.role === 'master_admin') {
    return { ...base, state: 'admin_active', routeTarget: 'crm_dashboard' };
  }

  // Invited Staff path (checked strictly before any Admin workspace creation path)
  if (input.role === 'company_staff' || input.pendingInvite) {
    if (
      input.pendingInvite &&
      (input.pendingInvite.status === 'expired' ||
        input.pendingInvite.status === 'invalid' ||
        input.pendingInvite.status === 'revoked') &&
      !input.hasActiveMemberAccess
    ) {
      return { ...base, state: 'invite_invalid_or_expired', routeTarget: 'blocked_invite' };
    }
    if (byosVerificationStatus === 'repair_required') {
      return { ...base, state: 'byos_repair_required', routeTarget: 'byos_repair' };
    }
    if (staffStatus === 'in_progress') {
      return { ...base, state: 'staff_provisioning_in_progress', routeTarget: 'staff_onboarding' };
    }
    if (staffStatus === 'failed') {
      return { ...base, state: 'staff_provisioning_failed', routeTarget: 'staff_onboarding' };
    }
    if (input.hasActiveMemberAccess && staffStatus === 'completed' && Boolean(memberFolderId)) {
      if (byosStatus !== 'connected') {
        return { ...base, state: 'byos_disconnected', routeTarget: 'byos_repair' };
      }
      return { ...base, state: 'staff_active', routeTarget: 'crm_dashboard' };
    }
    return { ...base, state: 'invited_staff_pending', routeTarget: 'staff_onboarding' };
  }

  // Company Admin path
  if (input.workspaceId && input.role === 'company_admin') {
    if (byosVerificationStatus === 'repair_required') {
      return { ...base, state: 'byos_repair_required', routeTarget: 'byos_repair' };
    }
    if (input.adminOnboardingCompleted === false) {
      return {
        ...base,
        state: input.adminOnboardingInProgress
          ? 'admin_onboarding_in_progress'
          : 'admin_onboarding_required',
        routeTarget: 'admin_onboarding',
      };
    }
    if (byosStatus !== 'connected') {
      return { ...base, state: 'byos_disconnected', routeTarget: 'byos_setup' };
    }
    return { ...base, state: 'admin_active', routeTarget: 'crm_dashboard' };
  }

  // Brand-new verified user with no workspace and no invite → Admin onboarding required
  return { ...base, state: 'admin_onboarding_required', routeTarget: 'admin_onboarding' };
}

export function getStaffStepIndex(step: StaffProvisioningStepId | null): number {
  if (!step) return -1;
  return STAFF_PROVISIONING_STEPS.findIndex((s) => s.id === step);
}
