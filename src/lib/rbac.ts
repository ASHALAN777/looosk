import type { IdTokenResult, User } from 'firebase/auth';
import type { SystemRole, Workspace } from '../types/crm';
import { SUPER_ADMIN_EMAIL } from './adminConfig';

export interface UserAccessContext {
  uid: string | null;
  email: string | null;
  emailVerified: boolean;
  systemRole: SystemRole;
  companyId: string | null;
  isMasterAdmin: boolean;
  isAdminStaff: boolean;
  isCompanyAdmin: boolean;
  isCompanyStaff: boolean;
}

/**
 * Derives cryptographically verified RBAC claims from a Firebase Auth IdTokenResult.
 * Never trusts client-writable profile fields for `master_admin` escalation.
 */
export function extractAccessContextFromTokenResult(
  user: User | null | undefined,
  tokenResult: Pick<IdTokenResult, 'claims'> | null | undefined,
  workspace?: Pick<Workspace, 'id' | 'ownerId' | 'companyId'> | null
): UserAccessContext {
  const claims = tokenResult?.claims ?? {};
  const hasAdminClaim = claims.admin === true;
  const claimRole = typeof claims.role === 'string' ? claims.role : undefined;
  const claimCompanyId =
    typeof claims.companyId === 'string' && claims.companyId.trim()
      ? claims.companyId.trim()
      : null;

  if (!user) {
    // Local guest demo session acts as local workspace owner (`company_admin`) for offline exploration.
    return {
      uid: null,
      email: null,
      emailVerified: false,
      systemRole: 'company_admin',
      companyId: workspace?.companyId || workspace?.id || null,
      isMasterAdmin: false,
      isAdminStaff: false,
      isCompanyAdmin: true,
      isCompanyStaff: false,
    };
  }

  let systemRole: SystemRole = 'company_admin';
  const isSuperUser = (user.email || '').trim().toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();
  if ((hasAdminClaim || isSuperUser) && user.emailVerified) {
    systemRole = 'master_admin';
  } else if (claimRole === 'admin_staff' && user.emailVerified) {
    systemRole = 'admin_staff';
  } else if (claimRole === 'company_staff') {
    systemRole = 'company_staff';
  } else if (claimRole === 'company_admin') {
    systemRole = 'company_admin';
  } else if (workspace && workspace.ownerId && workspace.ownerId !== user.uid) {
    systemRole = 'company_staff';
  }

  const companyId = claimCompanyId || workspace?.companyId || workspace?.id || user.uid;

  return {
    uid: user.uid,
    email: user.email || null,
    emailVerified: Boolean(user.emailVerified),
    systemRole,
    companyId,
    isMasterAdmin: systemRole === 'master_admin',
    isAdminStaff: systemRole === 'admin_staff',
    isCompanyAdmin: systemRole === 'company_admin' || systemRole === 'master_admin',
    isCompanyStaff: systemRole === 'company_staff',
  };
}

export function canManageTeam(ctx: UserAccessContext): boolean {
  return ctx.isCompanyAdmin && !ctx.isCompanyStaff && !ctx.isAdminStaff;
}

export function canManageBilling(ctx: UserAccessContext): boolean {
  return ctx.isCompanyAdmin && !ctx.isCompanyStaff && !ctx.isAdminStaff;
}

export function canViewAuditLogs(ctx: UserAccessContext): boolean {
  return (ctx.isCompanyAdmin && !ctx.isCompanyStaff) || ctx.isMasterAdmin || ctx.isAdminStaff;
}

export function canManageStorageConnections(ctx: UserAccessContext): boolean {
  return ctx.isCompanyAdmin && !ctx.isCompanyStaff && !ctx.isAdminStaff;
}

export function canDeleteWorkspace(
  ctx: UserAccessContext,
  workspace?: Pick<Workspace, 'id' | 'ownerId' | 'ownerUid'> | null
): boolean {
  if (ctx.isMasterAdmin) return true;
  if (!ctx.isCompanyAdmin || ctx.isCompanyStaff || ctx.isAdminStaff || !ctx.uid) {
    return false;
  }
  if (!workspace) {
    return true;
  }
  return (
    workspace.ownerId === ctx.uid ||
    (Boolean(workspace.ownerUid) && workspace.ownerUid === ctx.uid) ||
    workspace.id === ctx.uid
  );
}

export function canAccessMasterAdmin(ctx: UserAccessContext): boolean {
  return (ctx.isMasterAdmin || ctx.isAdminStaff) && ctx.emailVerified;
}

export function canAccessAssignedRecord(
  ctx: UserAccessContext,
  recordOwnerId: string | undefined | null,
  staffVisibilityMode: 'all' | 'assigned' | undefined,
  sharedWithUids?: string[] | null
): boolean {
  if (!ctx.isCompanyStaff) return true;
  if (staffVisibilityMode !== 'assigned') return true;
  if (!ctx.uid) return false;
  if (recordOwnerId === ctx.uid) return true;
  return Array.isArray(sharedWithUids) && sharedWithUids.includes(ctx.uid);
}

export function filterRecordsForStaffVisibility<
  T extends { ownerId: string; sharedWithUids?: string[] | null }
>(
  records: T[],
  ctx: UserAccessContext,
  staffVisibilityMode: 'all' | 'assigned' | undefined
): T[] {
  if (!ctx.isCompanyStaff || staffVisibilityMode !== 'assigned') return records;
  if (!ctx.uid) return [];
  return records.filter(
    (item) =>
      item.ownerId === ctx.uid ||
      (Array.isArray(item.sharedWithUids) && item.sharedWithUids.includes(ctx.uid!))
  );
}

export type RecordAccessLevel = 'owner' | 'admin' | 'edit' | 'view' | 'none';

export interface ShareableRecordAccessFields {
  ownerId?: string | null;
  sharedWithUids?: string[] | null;
  collaborators?: Array<{ uid: string; permission?: 'view' | 'edit' }> | null;
}

export function getRecordAccessLevel(
  ctx: UserAccessContext,
  record: ShareableRecordAccessFields | null | undefined,
  staffVisibilityMode: 'all' | 'assigned' | undefined
): RecordAccessLevel {
  if (!record) return 'none';
  if (!ctx.isCompanyStaff) return 'admin';
  if (!ctx.uid) return 'none';
  if (record.ownerId && record.ownerId === ctx.uid) return 'owner';

  const collab = Array.isArray(record.collaborators)
    ? record.collaborators.find((c) => c.uid === ctx.uid)
    : undefined;
  if (collab) {
    return collab.permission === 'view' ? 'view' : 'edit';
  }
  const inSharedList = Array.isArray(record.sharedWithUids) && record.sharedWithUids.includes(ctx.uid);
  if (inSharedList) {
    return 'edit';
  }
  if (staffVisibilityMode !== 'assigned') {
    return 'edit';
  }
  return 'none';
}

export function canEditSharedRecord(
  ctx: UserAccessContext,
  record: ShareableRecordAccessFields | null | undefined,
  staffVisibilityMode: 'all' | 'assigned' | undefined
): boolean {
  const level = getRecordAccessLevel(ctx, record, staffVisibilityMode);
  return level === 'admin' || level === 'owner' || level === 'edit';
}

export function canDeleteSharedRecord(
  ctx: UserAccessContext,
  record: ShareableRecordAccessFields | null | undefined,
  staffVisibilityMode: 'all' | 'assigned' | undefined
): boolean {
  const level = getRecordAccessLevel(ctx, record, staffVisibilityMode);
  if (level === 'admin' || level === 'owner') return true;
  if (!ctx.isCompanyStaff) return true;
  // View-only collaborators may never delete; in assigned mode only owner/admin may delete
  if (level === 'view' || level === 'none') return false;
  return staffVisibilityMode !== 'assigned';
}

export function canInviteOrDeleteAdminStaff(
  role: 'master_admin' | 'admin_staff' | null | undefined
): boolean {
  return role === 'master_admin';
}
