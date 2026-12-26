import {
  CUSTOM_ROLE_PERMISSION_LABELS,
  CustomRolePermissionKey,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  WorkspaceBackupSnapshot,
} from '../types/crm';

export interface EffectiveCustomRolePermissions {
  isCompanyAdmin: boolean;
  hasCustomRole: boolean;
  customRoleId: string | null;
  customRoleName: string | null;
  permissions: CustomRolePermissionKey[];
}

export class CustomRolePermissionError extends Error {
  status: number;
  code: 'CUSTOM_ROLE_FORBIDDEN';
  permission: CustomRolePermissionKey;

  constructor(permission: CustomRolePermissionKey, message?: string) {
    const label = CUSTOM_ROLE_PERMISSION_LABELS[permission] || permission;
    super(
      message ||
        `Forbidden: your assigned custom role does not include "${label}".`
    );
    this.name = 'CustomRolePermissionError';
    this.status = 403;
    this.code = 'CUSTOM_ROLE_FORBIDDEN';
    this.permission = permission;
  }
}

function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableNormalize);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    const normalized: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      normalized[k] = stableNormalize(v);
    }
    return normalized;
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableNormalize(value));
}

function isLeadContact(contact: Record<string, unknown>): boolean {
  const stage =
    typeof contact.lifecycleStage === 'string'
      ? contact.lifecycleStage.trim().toLowerCase()
      : '';
  return stage === '' || stage === 'lead';
}

function indexById(items: unknown): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(items)) return map;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (id) map.set(id, rec);
  }
  return map;
}

/**
 * Checks whether the caller has a specific custom-role permission.
 * - Company Admins / Master Admins always pass.
 * - Staff members with NO assigned custom role keep baseline access ONLY for
 *   non-admin actions explicitly opted into by the caller via `denyIfNoCustomRole`.
 * - Staff members WITH an assigned custom role must explicitly have the key in
 *   their role's `permissions` array.
 */
export function hasEffectiveCustomRolePermission(
  effective: EffectiveCustomRolePermissions,
  permission: CustomRolePermissionKey,
  options?: { denyIfNoCustomRole?: boolean }
): boolean {
  if (effective.isCompanyAdmin) return true;
  if (!effective.hasCustomRole) {
    return !options?.denyIfNoCustomRole;
  }
  return effective.permissions.includes(permission);
}

export function assertCustomRolePermission(
  effective: EffectiveCustomRolePermissions,
  permission: CustomRolePermissionKey,
  options?: { denyIfNoCustomRole?: boolean; message?: string }
): void {
  if (!hasEffectiveCustomRolePermission(effective, permission, options)) {
    throw new CustomRolePermissionError(permission, options?.message);
  }
}

const ADMIN_OR_DELEGATED_PERMISSIONS = new Set<CustomRolePermissionKey>([
  'invite_team_members',
  'suspend_team_members',
  'manage_custom_roles',
  'view_company_revenue',
]);

/**
 * Canonical client+server evaluator across all 15 permissions:
 * - Admin / Team Administration & Company Revenue permissions require explicit
 *   admin status or an assigned custom role granting that permission.
 * - Operational/collaboration/reporting rules allow baseline staff without an
 *   assigned custom role and restrict staff WITH an assigned custom role strictly
 *   to the keys enabled in their role.
 */
export function canPerformCustomRoleAction(
  effective: EffectiveCustomRolePermissions | null | undefined,
  permission: CustomRolePermissionKey
): boolean {
  if (!effective) return true;
  const denyIfNoCustomRole = ADMIN_OR_DELEGATED_PERMISSIONS.has(permission);
  return hasEffectiveCustomRolePermission(effective, permission, { denyIfNoCustomRole });
}

/**
 * Enforces `transfer_records` / `assign_leads` when a sync operation updates or
 * restores a contact, company, or deal and changes `ownerId`.
 */
export function assertSyncOwnershipChangePermission(params: {
  module: string;
  opType: string;
  existingRecord: Record<string, unknown> | null;
  incomingPayload: Record<string, unknown>;
  effectivePermissions: EffectiveCustomRolePermissions;
}): void {
  const { module, opType, existingRecord, incomingPayload, effectivePermissions } = params;
  if (effectivePermissions.isCompanyAdmin || !effectivePermissions.hasCustomRole) {
    return;
  }
  if (opType !== 'update' && opType !== 'restore') return;
  if (module !== 'contacts' && module !== 'companies' && module !== 'deals') return;
  if (!existingRecord) return;

  const prevOwner =
    typeof existingRecord.ownerId === 'string' ? existingRecord.ownerId.trim() : '';
  const nextOwner =
    typeof incomingPayload.ownerId === 'string' ? incomingPayload.ownerId.trim() : '';
  if (!nextOwner || nextOwner === prevOwner) return;

  const allowed = new Set<CustomRolePermissionKey>(effectivePermissions.permissions);
  if (module === 'contacts') {
    const mergedStage =
      typeof incomingPayload.lifecycleStage === 'string'
        ? incomingPayload.lifecycleStage
        : typeof existingRecord.lifecycleStage === 'string'
          ? existingRecord.lifecycleStage
          : '';
    if (isLeadContact({ lifecycleStage: mergedStage })) {
      if (!allowed.has('assign_leads') && !allowed.has('transfer_records')) {
        throw new CustomRolePermissionError(
          'assign_leads',
          'Forbidden: your assigned custom role requires "Assign and Route Inbound Leads" or "Transfer Record Ownership" to reassign leads.'
        );
      }
      return;
    }
  }

  if (!allowed.has('transfer_records')) {
    throw new CustomRolePermissionError('transfer_records');
  }
}

/**
 * Strips non-structural volatile fields when comparing deals so pure sync
 * metadata updates never trigger false `manage_deals` rejections.
 */
function canonicalDealPayload(deal: Record<string, unknown>): string {
  const clone: Record<string, unknown> = { ...deal };
  delete clone.syncStatus;
  delete clone.lastSyncedAt;
  delete clone.localRevision;
  return stableJson(clone);
}

/**
 * Server-side enforcement for the 5 CRM-snapshot-level custom role rules:
 *   1. `create_leads`          — newly added contacts whose lifecycleStage is Lead
 *   2. `create_contacts`       — newly added contacts whose lifecycleStage is not Lead
 *   3. `create_companies`      — newly added company records
 *   4. `manage_deals`          — created, modified, or deleted deal records
 *   5. `manage_sales_pipeline` — modified workspace pipelines or customStages
 *
 * Only runs restrictions when the caller is NOT a Company Admin AND has an
 * assigned custom role (`hasCustomRole === true`). Throws
 * `CustomRolePermissionError` (HTTP 403) on the first denied mutation.
 */
export function assertCustomRoleSnapshotPermissions(params: {
  existingSnapshot: WorkspaceBackupSnapshot | null;
  incomingSnapshot: WorkspaceBackupSnapshot;
  effectivePermissions: EffectiveCustomRolePermissions;
}): void {
  const { existingSnapshot, incomingSnapshot, effectivePermissions } = params;
  if (effectivePermissions.isCompanyAdmin || !effectivePermissions.hasCustomRole) {
    return;
  }

  const allowed = new Set<CustomRolePermissionKey>(effectivePermissions.permissions);

  // 1 & 2. New leads vs new contacts
  const existingContacts = indexById(existingSnapshot?.contacts);
  const incomingContacts = indexById(incomingSnapshot?.contacts);
  for (const [id, contact] of incomingContacts) {
    if (existingContacts.has(id)) continue;
    if (isLeadContact(contact)) {
      if (!allowed.has('create_leads')) {
        throw new CustomRolePermissionError('create_leads');
      }
    } else if (!allowed.has('create_contacts')) {
      throw new CustomRolePermissionError('create_contacts');
    }
  }

  // 3. New companies
  const existingCompanies = indexById(existingSnapshot?.companies);
  const incomingCompanies = indexById(incomingSnapshot?.companies);
  for (const id of incomingCompanies.keys()) {
    if (existingCompanies.has(id)) continue;
    if (!allowed.has('create_companies')) {
      throw new CustomRolePermissionError('create_companies');
    }
  }

  // 4. Create, edit, or delete deals
  const existingDeals = indexById(existingSnapshot?.deals);
  const incomingDeals = indexById(incomingSnapshot?.deals);
  let dealsChanged = existingDeals.size !== incomingDeals.size;
  if (!dealsChanged) {
    for (const [id, incomingDeal] of incomingDeals) {
      const existingDeal = existingDeals.get(id);
      if (!existingDeal) {
        dealsChanged = true;
        break;
      }
      if (canonicalDealPayload(existingDeal) !== canonicalDealPayload(incomingDeal)) {
        dealsChanged = true;
        break;
      }
    }
  }
  if (dealsChanged && !allowed.has('manage_deals')) {
    throw new CustomRolePermissionError('manage_deals');
  }

  // 5. Pipeline & custom stage configuration changes
  const existingPipelines =
    Array.isArray(existingSnapshot?.workspace?.pipelines) &&
    existingSnapshot.workspace.pipelines.length > 0
      ? existingSnapshot.workspace.pipelines
      : DEFAULT_PIPELINES;
  const incomingPipelines =
    Array.isArray(incomingSnapshot?.workspace?.pipelines) &&
    incomingSnapshot.workspace.pipelines.length > 0
      ? incomingSnapshot.workspace.pipelines
      : DEFAULT_PIPELINES;

  const existingStages =
    Array.isArray(existingSnapshot?.workspace?.customStages) &&
    existingSnapshot.workspace.customStages.length > 0
      ? existingSnapshot.workspace.customStages
      : DEFAULT_PIPELINE_STAGES;
  const incomingStages =
    Array.isArray(incomingSnapshot?.workspace?.customStages) &&
    incomingSnapshot.workspace.customStages.length > 0
      ? incomingSnapshot.workspace.customStages
      : DEFAULT_PIPELINE_STAGES;

  const pipelinesChanged = stableJson(existingPipelines) !== stableJson(incomingPipelines);
  const stagesChanged = stableJson(existingStages) !== stableJson(incomingStages);
  if ((pipelinesChanged || stagesChanged) && !allowed.has('manage_sales_pipeline')) {
    throw new CustomRolePermissionError('manage_sales_pipeline');
  }
}
