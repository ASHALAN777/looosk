import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveTeamHubSeatMetrics,
  type SeatDisplayBillingSummaryLike,
  type SeatDisplayInviteLike,
  type SeatDisplayMemberLike,
} from './seatDisplay';
import type { AuthoritativeSeatBreakdown } from './dodoBilling';

function makeBilling(
  overrides: Partial<SeatDisplayBillingSummaryLike> = {}
): SeatDisplayBillingSummaryLike {
  return {
    baseSeats: 9,
    extraSeats: 0,
    totalAllowedStaff: 9, // 1 owner + 9 staff = 10 purchased seats
    excessSeatsCount: 0,
    isPlanActive: true,
    ...overrides,
  };
}

function makeTeamSeats(
  overrides: Partial<AuthoritativeSeatBreakdown & { entitlementSynced?: boolean }> = {}
): AuthoritativeSeatBreakdown & { entitlementSynced?: boolean } {
  return {
    purchasedSeats: 10,
    baseSeats: 9,
    extraSeats: 0,
    totalAllowedStaff: 9,
    activeMembersCount: 4, // 1 owner + 3 staff
    reservedPendingInvitesCount: 0,
    suspendedMembersCount: 0,
    availableSeats: 6,
    isPlanActive: true,
    excessSeatsCount: 0,
    entitlementSynced: true,
    ...overrides,
  };
}

function makeMembers(activeStaffCount: number, ownerId = 'owner-1'): SeatDisplayMemberLike[] {
  const list: SeatDisplayMemberLike[] = [
    { uid: ownerId, status: 'active', systemRole: 'company_admin' },
  ];
  for (let i = 1; i <= activeStaffCount; i++) {
    list.push({ uid: `staff-${i}`, status: 'active', systemRole: 'staff' });
  }
  return list;
}

function makeInvites(pendingCount: number): SeatDisplayInviteLike[] {
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  return Array.from({ length: pendingCount }, () => ({
    status: 'pending',
    expiresAt: future,
  }));
}

test('10 purchased seats with 4 active people and 0 pending shows 10 purchased, 4 used, 6 free', () => {
  const members = makeMembers(3);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({ totalAllowedStaff: 9 }),
    teamSeats: makeTeamSeats({
      purchasedSeats: 10,
      activeMembersCount: 4,
      reservedPendingInvitesCount: 0,
      availableSeats: 6,
    }),
    directoryMembers: members,
    workspaceMembers: members,
    inviteCodes: [],
    ownerId: 'owner-1',
    isDemoMode: false,
  });

  assert.equal(result.purchasedSeats, 10);
  assert.equal(result.usedSeats, 4);
  assert.equal(result.activeMembersCount, 4);
  assert.equal(result.pendingInvitesCount, 0);
  assert.equal(result.availableSeats, 6);
  assert.equal(result.source, 'server_entitlement');
});

test('10 purchased seats with 4 active and 2 pending invites reserves pending separately and shows 4 free', () => {
  const members = makeMembers(3);
  const invites = makeInvites(2);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({ totalAllowedStaff: 9 }),
    teamSeats: makeTeamSeats({
      purchasedSeats: 10,
      activeMembersCount: 4,
      reservedPendingInvitesCount: 2,
      availableSeats: 4,
    }),
    directoryMembers: members,
    workspaceMembers: members,
    inviteCodes: invites,
    ownerId: 'owner-1',
    isDemoMode: false,
  });

  assert.equal(result.purchasedSeats, 10);
  assert.equal(result.usedSeats, 4);
  assert.equal(result.pendingInvitesCount, 2);
  assert.equal(result.availableSeats, 4);
});

test('unsynced cold-start teamSeats (default 6 seats) NEVER overrides verified backend billingSummary (10 seats)', () => {
  const members = makeMembers(3);
  const invites = makeInvites(1);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({ totalAllowedStaff: 9 }),
    teamSeats: makeTeamSeats({
      purchasedSeats: 6, // stale default baseSeats: 5 + 1 owner
      baseSeats: 5,
      totalAllowedStaff: 5,
      activeMembersCount: 1,
      availableSeats: 5,
      entitlementSynced: false,
    }),
    directoryMembers: members,
    workspaceMembers: members,
    inviteCodes: invites,
    ownerId: 'owner-1',
    isDemoMode: false,
  });

  assert.equal(result.purchasedSeats, 10);
  assert.equal(result.usedSeats, 4);
  assert.equal(result.pendingInvitesCount, 1);
  assert.equal(result.availableSeats, 5);
  assert.equal(result.source, 'workspace_billing_summary');
});

test('filtered or smaller displayed member list never shrinks purchased capacity below authoritative entitlement', () => {
  const ownerOnly = makeMembers(0);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({ totalAllowedStaff: 9 }),
    teamSeats: makeTeamSeats({
      purchasedSeats: 10,
      activeMembersCount: 4,
      reservedPendingInvitesCount: 0,
      availableSeats: 6,
    }),
    directoryMembers: ownerOnly,
    workspaceMembers: ownerOnly,
    inviteCodes: [],
    ownerId: 'owner-1',
    isDemoMode: false,
  });

  assert.equal(result.purchasedSeats, 10);
  assert.equal(result.usedSeats, 4);
  assert.equal(result.availableSeats, 6);
});

test('10/10 full workspace clamps available seats to 0', () => {
  const members = makeMembers(9);
  const invites = makeInvites(1);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({ totalAllowedStaff: 9 }),
    teamSeats: makeTeamSeats({
      purchasedSeats: 10,
      activeMembersCount: 10,
      reservedPendingInvitesCount: 1,
      availableSeats: 0,
    }),
    directoryMembers: members,
    workspaceMembers: members,
    inviteCodes: invites,
    ownerId: 'owner-1',
    isDemoMode: false,
  });

  assert.equal(result.purchasedSeats, 10);
  assert.equal(result.usedSeats, 10);
  assert.equal(result.pendingInvitesCount, 1);
  assert.equal(result.availableSeats, 0);
});

test('expired/inactive plan preserves owner-only capacity (1) and 0 available seats', () => {
  const members = makeMembers(3);
  const invites = makeInvites(2);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({
      isPlanActive: false,
      totalAllowedStaff: 9,
    }),
    teamSeats: null,
    directoryMembers: members,
    workspaceMembers: members,
    inviteCodes: invites,
    ownerId: 'owner-1',
    isDemoMode: false,
  });

  assert.equal(result.purchasedSeats, 1);
  assert.equal(result.usedSeats, 4);
  assert.equal(result.pendingInvitesCount, 2);
  assert.equal(result.availableSeats, 0);
  assert.equal(result.isPlanActive, false);
});

test('demo mode uses member counts cleanly without shrinking purchased capacity below active members', () => {
  const members = makeMembers(3);
  const invites = makeInvites(1);
  const result = resolveTeamHubSeatMetrics({
    billingSummary: makeBilling({ totalAllowedStaff: 9 }),
    teamSeats: null,
    directoryMembers: members,
    workspaceMembers: members,
    inviteCodes: invites,
    ownerId: 'owner-1',
    isDemoMode: true,
  });

  assert.equal(result.source, 'demo');
  assert.equal(result.purchasedSeats, 10);
  assert.equal(result.usedSeats, 4);
  assert.equal(result.pendingInvitesCount, 1);
  assert.equal(result.availableSeats, 5);
});
