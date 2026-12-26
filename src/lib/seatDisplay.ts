import type { AuthoritativeSeatBreakdown } from './dodoBilling.ts';

export interface SeatDisplayMemberLike {
  uid?: string;
  status?: string;
  systemRole?: string;
}

export interface SeatDisplayInviteLike {
  status?: string;
  expiresAt?: Date | string | null;
}

export interface SeatDisplayBillingSummaryLike {
  totalAllowedStaff: number;
  baseSeats: number;
  extraSeats: number;
  excessSeatsCount: number;
  isPlanActive: boolean;
}

export interface TeamHubSeatMetrics {
  /** Total workspace seats including the 1 Company Owner seat. */
  purchasedSeats: number;
  /** Base staff seats from the active plan (owner excluded). */
  baseSeats: number;
  /** Additional purchased staff seats (owner excluded). */
  extraSeats: number;
  /** Total allowed staff seats (purchasedSeats - 1 when active). */
  totalAllowedStaff: number;
  /** Total occupied seats (1 Company Owner + active staff). */
  usedSeats: number;
  /** Alias for usedSeats (matches AuthoritativeSeatBreakdown.activeMembersCount). */
  activeMembersCount: number;
  /** Active non-owner staff occupying seats. */
  activeStaffCount: number;
  /** Active pending (unexpired) invitations reserving seats. */
  pendingInvitesCount: number;
  /** Alias for pendingInvitesCount (matches AuthoritativeSeatBreakdown). */
  reservedPendingInvitesCount: number;
  /** Suspended members (do not occupy active seats). */
  suspendedMembersCount: number;
  /** Remaining open seats = max(0, purchasedSeats - usedSeats - pendingInvitesCount). */
  availableSeats: number;
  excessSeatsCount: number;
  isPlanActive: boolean;
  source: 'server_entitlement' | 'workspace_billing_summary' | 'demo';
}

export interface ResolveTeamHubSeatMetricsInput {
  teamSeats: (AuthoritativeSeatBreakdown & { entitlementSynced?: boolean }) | null;
  billingSummary: SeatDisplayBillingSummaryLike;
  directoryMembers: SeatDisplayMemberLike[];
  workspaceMembers: SeatDisplayMemberLike[];
  inviteCodes: SeatDisplayInviteLike[];
  ownerId?: string | null;
  isDemoMode: boolean;
  now?: Date;
}

function isInvitePendingActive(inv: SeatDisplayInviteLike, nowMs: number): boolean {
  if (inv.status !== 'pending') return false;
  if (!inv.expiresAt) return true;
  const expMs = inv.expiresAt instanceof Date ? inv.expiresAt.getTime() : new Date(inv.expiresAt).getTime();
  return !Number.isFinite(expMs) || expMs > nowMs;
}

/**
 * Single canonical seat-capacity & occupancy calculation shared by every Team Hub
 * section (header pill, overview KPIs, Members tab seat pool, invite controls).
 *
 * Invariants (matching server-side computeAuthoritativeSeatBreakdown):
 *   - purchasedSeats = isPlanActive ? Math.max(1, 1 + totalAllowedStaff) : 1
 *   - usedSeats (activeMembersCount) = 1 (owner) + activeStaffCount
 *   - availableSeats = isPlanActive ? Math.max(0, purchasedSeats - usedSeats - pendingInvitesCount) : 0
 *   - Pending invitations are always surfaced separately from used seats.
 */
export function resolveTeamHubSeatMetrics(
  input: ResolveTeamHubSeatMetricsInput
): TeamHubSeatMetrics {
  const nowMs = (input.now ?? new Date()).getTime();
  const ownerId = input.ownerId || 'local';

  const activeDirMembers = input.directoryMembers.filter((m) => m.status === 'active');
  const activeStaffFromDir = activeDirMembers.filter(
    (m) => m.uid !== ownerId && m.systemRole !== 'company_admin'
  ).length;
  const activeStaffFromWs =
    input.workspaceMembers.length > 0
      ? input.workspaceMembers.filter((m) => m.status === 'active' && m.uid !== ownerId).length
      : activeStaffFromDir;
  const pendingFromInvites = input.inviteCodes.filter((i) => isInvitePendingActive(i, nowMs)).length;
  const suspendedFromDir = input.directoryMembers.filter((m) => m.status === 'suspended').length;

  if (input.isDemoMode) {
    const activeStaffCount = Math.max(activeStaffFromWs, activeStaffFromDir);
    const totalAllowedStaff = Math.max(input.billingSummary.totalAllowedStaff, activeStaffCount);
    const purchasedSeats = Math.max(1, 1 + totalAllowedStaff);
    const usedSeats = 1 + activeStaffCount;
    const availableSeats = Math.max(0, purchasedSeats - usedSeats - pendingFromInvites);
    return {
      purchasedSeats,
      baseSeats: input.billingSummary.baseSeats,
      extraSeats: input.billingSummary.extraSeats,
      totalAllowedStaff,
      usedSeats,
      activeMembersCount: usedSeats,
      activeStaffCount,
      pendingInvitesCount: pendingFromInvites,
      reservedPendingInvitesCount: pendingFromInvites,
      suspendedMembersCount: suspendedFromDir,
      availableSeats,
      excessSeatsCount: Math.max(0, activeStaffCount - totalAllowedStaff),
      isPlanActive: true,
      source: 'demo',
    };
  }

  const serverSeats = input.teamSeats;
  const serverHasAuthoritativeSync = Boolean(serverSeats && serverSeats.entitlementSynced === true);

  // Prefer server-synced entitlement breakdown. If the server returned an unsynced
  // cold-start breakdown while the verified workspace billing summary is loaded,
  // use the workspace billing summary capacity so purchased upgrades/add-ons are
  // never masked by a stale default seat limit.
  const useServerCapacity =
    Boolean(serverSeats) &&
    (serverHasAuthoritativeSync ||
      (!input.billingSummary.isPlanActive && serverSeats!.isPlanActive) ||
      (serverSeats!.totalAllowedStaff === input.billingSummary.totalAllowedStaff &&
        serverSeats!.isPlanActive === input.billingSummary.isPlanActive));

  if (useServerCapacity && serverSeats) {
    const isPlanActive = serverSeats.isPlanActive;
    const totalAllowedStaff = isPlanActive ? Math.max(0, serverSeats.totalAllowedStaff) : 0;
    const purchasedSeats = isPlanActive ? Math.max(1, 1 + totalAllowedStaff) : 1;
    const serverStaffCount = Math.max(0, serverSeats.activeMembersCount - 1);
    const activeStaffCount = Math.max(serverStaffCount, activeStaffFromWs, activeStaffFromDir);
    const usedSeats = 1 + activeStaffCount;
    const pendingInvitesCount = Math.max(serverSeats.reservedPendingInvitesCount, pendingFromInvites);
    const availableSeats = isPlanActive
      ? Math.max(0, purchasedSeats - usedSeats - pendingInvitesCount)
      : 0;
    return {
      purchasedSeats,
      baseSeats: serverSeats.baseSeats,
      extraSeats: serverSeats.extraSeats,
      totalAllowedStaff,
      usedSeats,
      activeMembersCount: usedSeats,
      activeStaffCount,
      pendingInvitesCount,
      reservedPendingInvitesCount: pendingInvitesCount,
      suspendedMembersCount: Math.max(serverSeats.suspendedMembersCount, suspendedFromDir),
      availableSeats,
      excessSeatsCount: isPlanActive ? Math.max(0, activeStaffCount - totalAllowedStaff) : 0,
      isPlanActive,
      source: 'server_entitlement',
    };
  }

  const isPlanActive = input.billingSummary.isPlanActive;
  const totalAllowedStaff = isPlanActive ? Math.max(0, input.billingSummary.totalAllowedStaff) : 0;
  const purchasedSeats = isPlanActive ? Math.max(1, 1 + totalAllowedStaff) : 1;
  const activeStaffCount = Math.max(activeStaffFromWs, activeStaffFromDir);
  const usedSeats = 1 + activeStaffCount;
  const pendingInvitesCount = pendingFromInvites;
  const availableSeats = isPlanActive
    ? Math.max(0, purchasedSeats - usedSeats - pendingInvitesCount)
    : 0;

  return {
    purchasedSeats,
    baseSeats: input.billingSummary.baseSeats,
    extraSeats: input.billingSummary.extraSeats,
    totalAllowedStaff,
    usedSeats,
    activeMembersCount: usedSeats,
    activeStaffCount,
    pendingInvitesCount,
    reservedPendingInvitesCount: pendingInvitesCount,
    suspendedMembersCount: suspendedFromDir,
    availableSeats,
    excessSeatsCount: isPlanActive ? Math.max(0, activeStaffCount - totalAllowedStaff) : 0,
    isPlanActive,
    source: 'workspace_billing_summary',
  };
}
