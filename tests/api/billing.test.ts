import crypto from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { generateTotpCode } from '../../src/lib/totp';
import {
  computeWorkspaceBillingSummary,
  EntitlementBillingCategory,
  getPlanDisplayName,
  PASS_GRACE_PERIOD_MS,
  RawEntitlementInput,
  recalculateEntitlementsPure,
  resolveEntitlementBillingCategory,
  SELF_SERVE_REFUND_WINDOW_MS,
  WorkspacePlanId,
} from '../../src/lib/billingPlans';
import {
  BillingHttpError,
  BillingPersistenceStore,
  BillingWorkspaceRecord,
} from '../../src/lib/dodoBilling';

interface MockAuditLog {
  workspaceId: string;
  action: string;
  entityType: string;
  entityId: string;
  metadata: Record<string, string | number | boolean>;
}

interface MockInviteRecord {
  id: string;
  code: string;
  email: string;
  workspaceId: string;
  status: 'pending' | 'accepted' | 'revoked';
  expiresAt: Date;
}

interface MockLicenseRecord {
  licenseKey: string;
  plan: 'starter' | 'team' | 'growth' | 'enterprise' | 'custom';
  seatsLimit: number;
  durationDays: number;
  status: 'active' | 'suspended';
  redeemedByWorkspaceId?: string;
}

function createInMemoryBillingStore() {
  const workspaces = new Map<string, BillingWorkspaceRecord>([
    [
      'ws_unactivated',
      {
        id: 'ws_unactivated',
        ownerId: 'admin_1',
        name: 'Acme Unactivated',
        plan: 'unactivated',
        licenseStatus: 'unactivated',
        baseSeats: 0,
        extraSeats: 0,
        licenseExpiresAt: null,
        activatedAt: null,
        suspended: false,
      },
    ],
    [
      'ws_starter',
      {
        id: 'ws_starter',
        ownerId: 'admin_1',
        name: 'Acme Starter',
        plan: 'starter',
        licenseStatus: 'active',
        baseSeats: 3,
        extraSeats: 0,
        licenseExpiresAt: new Date('2026-12-31T00:00:00Z'),
        activatedAt: new Date('2026-06-01T00:00:00Z'),
        lastPaymentId: 'pay_timed_starter',
        suspended: false,
      },
    ],
    [
      'ws_multiyear_recent',
      {
        id: 'ws_multiyear_recent',
        ownerId: 'admin_1',
        name: 'Acme Multi-Year Recent',
        plan: 'team',
        licenseStatus: 'active',
        baseSeats: 10,
        extraSeats: 5,
        licenseExpiresAt: null,
        activatedAt: new Date(Date.now() - 3 * 86_400_000),
        lastPaymentId: 'pay_multi_recent_1',
        suspended: false,
      },
    ],
    [
      'ws_multiyear_old',
      {
        id: 'ws_multiyear_old',
        ownerId: 'admin_1',
        name: 'Acme Multi-Year Old',
        plan: 'team',
        licenseStatus: 'active',
        baseSeats: 10,
        extraSeats: 0,
        licenseExpiresAt: null,
        activatedAt: new Date(Date.now() - 25 * 86_400_000),
        lastPaymentId: 'pay_multi_old_1',
        suspended: false,
      },
    ],
    [
      'ws_monthly_pass',
      {
        id: 'ws_monthly_pass',
        ownerId: 'admin_1',
        name: 'Acme 30-Day Pass',
        plan: 'custom',
        licenseStatus: 'active',
        baseSeats: 5,
        extraSeats: 1,
        licenseExpiresAt: new Date(Date.now() + 25 * 86_400_000),
        activatedAt: new Date(Date.now() - 5 * 86_400_000),
        lastPaymentId: 'pay_monthly_1',
        suspended: false,
      },
    ],
  ]);

  const activeStaffByWorkspace = new Map<string, Set<string>>([
    ['ws_unactivated', new Set()],
    ['ws_starter', new Set()],
    ['ws_multiyear_recent', new Set()],
    ['ws_multiyear_old', new Set()],
    ['ws_monthly_pass', new Set()],
  ]);
  const entitlementsByWorkspace = new Map<string, RawEntitlementInput[]>();
  const invites = new Map<string, MockInviteRecord>();
  const processedWebhooks = new Set<string>();
  const auditLogs: MockAuditLog[] = [];
  const paymentLedger: Array<{
    workspaceId: string;
    paymentId: string;
    kind: string;
    status: string;
    amountCents: number;
    planKey: string;
    planName: string;
    entitlementId: string;
    overriddenByEntitlementId?: string | null;
  }> = [];
  const licenses = new Map<string, MockLicenseRecord>([
    [
      'KST-TEST-TEAM-1010',
      {
        licenseKey: 'KST-TEST-TEAM-1010',
        plan: 'team',
        seatsLimit: 10,
        durationDays: 0,
        status: 'active',
      },
    ],
  ]);

  let inviteSeq = 0;
  let entSeq = 0;

  const bootstrapMockEntitlements = (ws: BillingWorkspaceRecord): RawEntitlementInput[] => {
    const existing = entitlementsByWorkspace.get(ws.id);
    if (existing) return existing;
    const seeded: RawEntitlementInput[] = [];
    if (ws.plan && ws.plan !== 'unactivated' && ws.licenseStatus === 'active') {
      const createdAt = ws.activatedAt || new Date();
      const durationDays =
        ws.plan === 'custom' ? 30 : ws.licenseExpiresAt === null ? 0 : ws.plan === 'starter' ? 365 : 730;
      const category: EntitlementBillingCategory =
        ws.plan === 'custom' ? 'monthly' : 'multi_year';
      const activePassId = `ent_boot_${ws.id}`;
      seeded.push({
        entitlementId: activePassId,
        paymentId: ws.lastPaymentId || `legacy_${ws.id}`,
        kind: 'pass',
        planKey: ws.plan,
        billingCategory: category,
        seats: ws.baseSeats || 0,
        durationDays,
        startsAt: createdAt,
        expiresAt: ws.licenseExpiresAt ?? null,
        graceEndsAt: ws.licenseExpiresAt
          ? new Date(ws.licenseExpiresAt.getTime() + PASS_GRACE_PERIOD_MS)
          : null,
        status: 'active',
        createdAt,
      });
      if ((ws.extraSeats || 0) > 0) {
        seeded.push({
          entitlementId: `ent_boot_seats_${ws.id}`,
          paymentId: ws.lastPaymentId || `legacy_${ws.id}`,
          kind: 'extra_seats',
          planKey: ws.plan,
          billingCategory: category,
          seats: ws.extraSeats || 0,
          durationDays,
          startsAt: createdAt,
          expiresAt: ws.licenseExpiresAt ?? null,
          graceEndsAt: ws.licenseExpiresAt
            ? new Date(ws.licenseExpiresAt.getTime() + PASS_GRACE_PERIOD_MS)
            : null,
          linkedPassEntitlementId: activePassId,
          status: 'active',
          createdAt,
        });
      }
    }
    entitlementsByWorkspace.set(ws.id, seeded);
    return seeded;
  };

  const syncMockWorkspace = (ws: BillingWorkspaceRecord, now: Date) => {
    const list = bootstrapMockEntitlements(ws);
    if (list.length === 0) return null;
    const state = recalculateEntitlementsPure(list, now);
    entitlementsByWorkspace.set(ws.id, state.entitlements);
    if (!ws.suspended) {
      ws.licenseStatus = state.effectiveStatus;
      ws.plan = state.planId;
      ws.baseSeats = state.baseSeats;
      ws.extraSeats = state.extraSeats;
      ws.licenseExpiresAt = state.expiresAt;
      ws.licenseGraceEndsAt = state.graceEndsAt;
      ws.activeEntitlementId = state.activeEntitlementId;
      ws.activatedAt = state.activatedAt;
      if (state.lastPaymentId) ws.lastPaymentId = state.lastPaymentId;
    }
    return state;
  };

  const store: BillingPersistenceStore = {
    async verifyWorkspaceAdmin(workspaceId, callerUid) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      if (ws.ownerId !== callerUid) {
        throw new BillingHttpError(403, 'Forbidden: only the Company Admin can perform billing actions.');
      }
      return { workspace: ws };
    },

    async getWorkspaceSeatUsage(workspaceId, callerUid) {
      const { workspace } = await this.verifyWorkspaceAdmin(workspaceId, callerUid);
      const activeStaff = activeStaffByWorkspace.get(workspaceId)?.size || 0;
      const now = Date.now();
      const pendingInvites = Array.from(invites.values()).filter(
        (i) => i.workspaceId === workspaceId && i.status === 'pending' && i.expiresAt.getTime() > now
      ).length;
      return { workspace, activeStaffCount: activeStaff, pendingInvitesCount: pendingInvites };
    },

    async processDodoWebhook({ webhookId, eventType, payload, now = new Date() }) {
      if (processedWebhooks.has(webhookId)) {
        return { duplicate: true, workspaceId: payload.data?.metadata?.workspaceId };
      }
      processedWebhooks.add(webhookId);
      const md = payload.data?.metadata || {};
      const workspaceId = String(md.workspaceId || '');
      const ws = workspaces.get(workspaceId);
      if (!ws) return { duplicate: false, workspaceId };

      const event = eventType.toLowerCase();
      if (event === 'payment.succeeded' || event === 'subscription.active') {
        const list = bootstrapMockEntitlements(ws);
        const stateBefore = recalculateEntitlementsPure(list, now);
        const working: RawEntitlementInput[] = [...stateBefore.entitlements];
        const paymentId = payload.data?.payment_id || `pay_${webhookId}`;

        if (md.addonType === 'extra_seats') {
          const add = Math.max(1, Number(md.extraSeatsToAdd ?? md.seatsToAdd) || 5);
          const category = resolveEntitlementBillingCategory({
            billingCategory: md.billingCategory,
            billingCycle: md.billingCycle,
            planKey: ws.plan,
            expiresAt: ws.licenseExpiresAt,
          });
          const livePasses = [
            ...(stateBefore.activePass ? [stateBefore.activePass] : []),
            ...stateBefore.scheduledQueue,
          ];
          const explicitTarget = md.targetEntitlementId
            ? livePasses.find(
                (p) => p.entitlementId === md.targetEntitlementId && p.billingCategory === category
              )
            : undefined;
          const matchedPass =
            explicitTarget || livePasses.find((p) => p.billingCategory === category) || null;
          entSeq += 1;
          working.push({
            entitlementId: `ent_seat_${entSeq}`,
            paymentId,
            kind: 'extra_seats',
            planKey: matchedPass?.planKey || ws.plan || 'starter',
            billingCategory: category,
            seats: add,
            durationDays: matchedPass?.durationDays || 0,
            startsAt: matchedPass?.startsAt || now,
            expiresAt: matchedPass?.expiresAt ?? null,
            graceEndsAt: matchedPass?.graceEndsAt ?? null,
            linkedPassEntitlementId: matchedPass?.entitlementId ?? null,
            status: matchedPass?.status || 'scheduled',
            createdAt: now,
          });
          entitlementsByWorkspace.set(workspaceId, working);
          syncMockWorkspace(ws, now);
          ws.lastPaymentId = paymentId;
        } else {
          const durationDays = Math.max(0, Number(md.durationDays) || 0);
          const extraAdd = Math.max(0, Number(md.extraSeatsToAdd ?? md.seatsToAdd) || 0);
          const planKey = (md.tier as BillingWorkspaceRecord['plan']) || 'starter';
          const baseSeats = Number(md.baseSeats) || 3;
          const billingCategory: EntitlementBillingCategory =
            planKey === 'custom' || (durationDays > 0 && durationDays <= 90)
              ? 'monthly'
              : 'multi_year';
          const overrideFlag =
            md.overrideCurrentPass === true ||
            String(md.overrideCurrentPass || '').toLowerCase() === 'true';

          entSeq += 1;
          const newPassId = `ent_pass_${entSeq}`;

          // Purchasing a newer paid pass permanently marks prior live passes as refundSuperseded
          for (const existingItem of working) {
            if (existingItem.kind !== 'pass' && existingItem.kind !== 'admin_grant') continue;
            if (
              existingItem.status === 'refunded' ||
              existingItem.status === 'overridden' ||
              existingItem.status === 'cancelled' ||
              existingItem.status === 'expired'
            ) {
              continue;
            }
            existingItem.refundSuperseded = true;
            existingItem.refundSupersededAt = now;
          }

          let startsAt = now;
          if (!overrideFlag && stateBefore.activePass) {
            const tail =
              stateBefore.scheduledQueue.length > 0
                ? stateBefore.scheduledQueue[stateBefore.scheduledQueue.length - 1]
                : stateBefore.activePass;
            if (tail.expiresAt) {
              startsAt = new Date(Math.max(now.getTime(), tail.expiresAt.getTime()));
            }
          } else if (overrideFlag && stateBefore.activePass) {
            const prevActive = working.find(
              (e) => e.entitlementId === stateBefore.activePass?.entitlementId
            );
            if (prevActive) {
              prevActive.status = 'overridden';
              prevActive.overriddenAt = now;
              prevActive.overriddenByEntitlementId = newPassId;
              paymentLedger.push({
                workspaceId,
                paymentId: `ovr_${String(prevActive.entitlementId || '')}_${now.getTime()}`,
                kind: 'override',
                status: 'overridden',
                amountCents: 0,
                planKey: String(prevActive.planKey || 'starter'),
                planName: `${getPlanDisplayName(prevActive.planKey as WorkspacePlanId)} (Overridden)`,
                entitlementId: String(prevActive.entitlementId || ''),
                overriddenByEntitlementId: newPassId,
              });
            }
          }

          const expiresAt =
            durationDays === 0 ? null : new Date(startsAt.getTime() + durationDays * 86_400_000);
          const graceEndsAt = expiresAt
            ? new Date(expiresAt.getTime() + PASS_GRACE_PERIOD_MS)
            : null;
          const initialStatus =
            !overrideFlag && stateBefore.activePass && startsAt.getTime() >= now.getTime()
              ? 'scheduled'
              : 'active';

          working.push({
            entitlementId: newPassId,
            paymentId,
            kind: 'pass',
            planKey,
            billingCategory,
            seats: baseSeats,
            durationDays,
            startsAt,
            expiresAt,
            graceEndsAt,
            status: initialStatus,
            createdAt: now,
          });

          if (extraAdd > 0) {
            entSeq += 1;
            working.push({
              entitlementId: `ent_bseat_${entSeq}`,
              paymentId,
              kind: 'extra_seats',
              planKey,
              billingCategory,
              seats: extraAdd,
              durationDays,
              startsAt,
              expiresAt,
              graceEndsAt,
              linkedPassEntitlementId: newPassId,
              status: initialStatus,
              createdAt: now,
            });
          }

          entitlementsByWorkspace.set(workspaceId, working);
          ws.suspended = false;
          syncMockWorkspace(ws, now);
          ws.lastPaymentId = paymentId;
        }
      } else if (event === 'refund.succeeded' || event === 'subscription.cancelled') {
        ws.licenseStatus = 'suspended';
        ws.extraSeats = 0;
      }
      return { duplicate: false, workspaceId };
    },

    async refundWorkspacePlan({
      workspaceId,
      callerUid,
      dodoApiKey,
      dodoBaseUrl,
      dodoFetch,
      paymentId,
      entitlementId,
      now = new Date(),
    }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      if (ws.ownerId !== callerUid) {
        throw new BillingHttpError(403, 'Forbidden: only Company Admins can request a refund.');
      }
      const ents = bootstrapMockEntitlements(ws);
      const state = recalculateEntitlementsPure(ents, now);
      const allPasses = [
        ...(state.activePass ? [state.activePass] : []),
        ...state.scheduledQueue,
      ];
      const targeted = Boolean(paymentId || entitlementId);
      const targetPass = entitlementId
        ? allPasses.find((p) => p.entitlementId === entitlementId)
        : paymentId
          ? allPasses.find((p) => p.paymentId === paymentId)
          : state.activePass;

      if (ws.suspended || !targetPass) {
        throw new BillingHttpError(409, 'Only active paid workspaces are eligible for a refund.');
      }
      if (targetPass.refundSuperseded) {
        throw new BillingHttpError(409, 'Refund unavailable — superseded by newer pass');
      }
      if (targetPass.refundBlockedReason) {
        throw new BillingHttpError(409, targetPass.refundBlockedReason);
      }
      if (targetPass.billingCategory !== 'multi_year' || targetPass.planKey === 'custom') {
        throw new BillingHttpError(
          403,
          '14-day self-serve refunds apply strictly to Multi-Year (1–2 Year) passes.'
        );
      }
      const resolvedPaymentId = targetPass.paymentId || ws.lastPaymentId || '';
      if (!resolvedPaymentId) {
        throw new BillingHttpError(400, 'No refundable Dodo payment ID is recorded.');
      }
      const purchaseTime = targetPass.createdAt.getTime();
      if (now.getTime() - purchaseTime > SELF_SERVE_REFUND_WINDOW_MS) {
        throw new BillingHttpError(
          403,
          'The 14-day self-serve refund window has expired for this Multi-Year pass.'
        );
      }

      const dodoResp = await dodoFetch(`${dodoBaseUrl}/refunds`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dodoApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          payment_id: resolvedPaymentId,
          reason: '14-day customer self-serve refund',
        }),
      });
      const dodoJson = (await dodoResp.json().catch(() => ({}))) as { refund_id?: string };
      if (!dodoResp.ok) {
        throw new BillingHttpError(502, 'Unable to process Dodo Payments refund.');
      }

      const hadOtherLivePasses = allPasses.length > 1;
      for (const item of state.entitlements) {
        if (item.entitlementId === targetPass.entitlementId) {
          item.status = 'refunded';
          item.refundedAt = now;
          item.refundId = dodoJson.refund_id || null;
        }
      }
      entitlementsByWorkspace.set(workspaceId, state.entitlements);
      const nextState = syncMockWorkspace(ws, now);
      auditLogs.push({
        workspaceId,
        action: 'PLAN_REFUNDED',
        entityType: 'workspace',
        entityId: workspaceId,
        metadata: {
          plan: targetPass.planKey,
          paymentId: resolvedPaymentId,
          entitlementId: targetPass.entitlementId,
          refundId: dodoJson.refund_id || '',
        },
      });

      if (!targeted && !hadOtherLivePasses) {
        return {
          ok: true,
          workspaceId,
          refundId: dodoJson.refund_id || null,
          paymentId: resolvedPaymentId,
          licenseStatus: 'refunded',
        };
      }

      return {
        ok: true,
        workspaceId,
        refundId: dodoJson.refund_id || null,
        paymentId: resolvedPaymentId,
        entitlementId: targetPass.entitlementId,
        licenseStatus: nextState?.effectiveStatus || 'refunded',
        planId: nextState?.planId || 'unactivated',
        planName: nextState?.planName || getPlanDisplayName('unactivated'),
        baseSeats: nextState?.baseSeats ?? 0,
        extraSeats: nextState?.extraSeats ?? 0,
        activeEntitlementId: nextState?.activeEntitlementId ?? null,
        queueRecalculated: hadOtherLivePasses,
        restoredPlanName: nextState?.activePass?.planName ?? null,
        queuedCount: nextState?.scheduledQueue.length ?? 0,
      };
    },

    async overrideWorkspacePass({
      workspaceId,
      entitlementId,
      callerUid,
      now = new Date(),
    }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      if (ws.ownerId !== callerUid) {
        throw new BillingHttpError(403, 'Forbidden: only Company Admins can override passes.');
      }
      const ents = bootstrapMockEntitlements(ws);
      const state = recalculateEntitlementsPure(ents, now);
      const liveQueueOrder = [
        ...(state.activePass ? [state.activePass] : []),
        ...state.scheduledQueue,
      ];
      const targetIdx = liveQueueOrder.findIndex((q) => q.entitlementId === entitlementId);
      const target = targetIdx >= 0 ? liveQueueOrder[targetIdx] : null;
      if (!target || target.status !== 'scheduled') {
        throw new BillingHttpError(404, 'Scheduled pass not found in queue.');
      }
      const passesAhead = liveQueueOrder.slice(0, targetIdx);
      const prevActiveId = state.activePass?.entitlementId ?? null;
      const closedEntitlementIds: string[] = [];

      for (const p of passesAhead) {
        const doc = state.entitlements.find((e) => e.entitlementId === p.entitlementId);
        if (doc) {
          doc.status = 'overridden';
          doc.overriddenAt = now;
          doc.overriddenByEntitlementId = entitlementId;
          closedEntitlementIds.push(doc.entitlementId);
          paymentLedger.push({
            workspaceId,
            paymentId: `ovr_${doc.entitlementId}_${now.getTime()}`,
            kind: 'override',
            status: 'overridden',
            amountCents: 0,
            planKey: doc.planKey,
            planName: `${getPlanDisplayName(doc.planKey)} (Overridden)`,
            entitlementId: doc.entitlementId,
            overriddenByEntitlementId: entitlementId,
          });
        }
      }
      const targetDoc = state.entitlements.find((e) => e.entitlementId === entitlementId);
      if (targetDoc) {
        targetDoc.status = 'active';
        targetDoc.startsAt = now;
        targetDoc.expiresAt =
          targetDoc.durationDays > 0
            ? new Date(now.getTime() + targetDoc.durationDays * 86_400_000)
            : null;
        targetDoc.graceEndsAt = targetDoc.expiresAt
          ? new Date(targetDoc.expiresAt.getTime() + PASS_GRACE_PERIOD_MS)
          : null;
      }
      entitlementsByWorkspace.set(workspaceId, state.entitlements);
      const nextState = syncMockWorkspace(ws, now)!;
      auditLogs.push({
        workspaceId,
        action: 'PASS_OVERRIDDEN',
        entityType: 'workspace',
        entityId: workspaceId,
        metadata: {
          activatedEntitlementId: entitlementId,
          overriddenEntitlementId: prevActiveId || '',
          closedCount: passesAhead.length,
          planId: nextState.planId,
        },
      });
      return {
        ok: true,
        workspaceId,
        activatedEntitlementId: entitlementId,
        overriddenEntitlementId: prevActiveId,
        closedCount: passesAhead.length,
        closedEntitlementIds,
        planId: nextState.planId,
        planName: nextState.planName,
        baseSeats: nextState.baseSeats,
        extraSeats: nextState.extraSeats,
        licenseExpiresAt: nextState.expiresAt ? nextState.expiresAt.toISOString() : null,
        graceEndsAt: nextState.graceEndsAt ? nextState.graceEndsAt.toISOString() : null,
      };
    },

    async cancelQueuedEntitlement({
      workspaceId,
      entitlementId,
      actorUid,
      now = new Date(),
    }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      const ents = bootstrapMockEntitlements(ws);
      const target = ents.find((e) => e.entitlementId === entitlementId);
      if (!target || target.kind === 'extra_seats') {
        throw new BillingHttpError(404, 'Pass entitlement not found.');
      }
      if (target.status !== 'scheduled') {
        throw new BillingHttpError(
          409,
          'Only queued (scheduled) packs can be cancelled cleanly without interrupting an active pass.'
        );
      }
      target.status = 'cancelled';
      entitlementsByWorkspace.set(workspaceId, ents);
      const nextState = syncMockWorkspace(ws, now)!;
      auditLogs.push({
        workspaceId,
        action: 'PASS_CANCELLED',
        entityType: 'entitlement',
        entityId: entitlementId,
        metadata: { actorUid, planKey: String(target.planKey || 'starter') },
      });
      return {
        ok: true,
        workspaceId,
        cancelledEntitlementId: entitlementId,
        planId: nextState.planId,
        planName: nextState.planName,
        baseSeats: nextState.baseSeats,
        extraSeats: nextState.extraSeats,
        licenseExpiresAt: nextState.expiresAt ? nextState.expiresAt.toISOString() : null,
        scheduledCount: nextState.scheduledQueue.length,
      };
    },

    async recalculateWorkspaceEntitlements({ workspaceId, now = new Date() }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      const nextState = syncMockWorkspace(ws, now);
      return {
        ok: true,
        workspaceId,
        licenseStatus: ws.licenseStatus || 'unactivated',
        planId: ws.plan || 'unactivated',
        baseSeats: ws.baseSeats || 0,
        extraSeats: ws.extraSeats || 0,
        activeEntitlementId: nextState?.activeEntitlementId ?? null,
        scheduledCount: nextState?.scheduledQueue.length ?? 0,
      };
    },

    async createStaffInvite({ workspaceId, email, invitedByUid, invitedByEmail, now = new Date() }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      if (ws.ownerId !== invitedByUid) {
        throw new BillingHttpError(403, 'Only Company Admins can generate staff invites.');
      }
      const activeStaff = activeStaffByWorkspace.get(workspaceId) || new Set<string>();
      const pendingInvites = Array.from(invites.values()).filter(
        (i) => i.workspaceId === workspaceId && i.status === 'pending' && i.expiresAt > now
      ).length;
      const ents = entitlementsByWorkspace.get(workspaceId);
      const summary = computeWorkspaceBillingSummary(
        ws,
        activeStaff.size,
        pendingInvites,
        now,
        undefined,
        ents
      );
      if (!summary.isPlanActive) {
        throw new BillingHttpError(403, 'Activate workspace plan before inviting staff.');
      }
      if (activeStaff.size + pendingInvites >= summary.totalAllowedStaff) {
        throw new BillingHttpError(403, 'Seat Limit Reached');
      }
      inviteSeq += 1;
      const code = `KST-INV000${inviteSeq}`;
      const record: MockInviteRecord = {
        id: `inv_${inviteSeq}`,
        code,
        email: email.toLowerCase(),
        workspaceId,
        status: 'pending',
        expiresAt: new Date(now.getTime() + 86_400_000),
      };
      invites.set(code, record);
      return {
        id: record.id,
        code,
        email: record.email,
        companyId: workspaceId,
        systemRole: 'company_staff',
        status: 'pending',
        invitedByUid,
        invitedByEmail,
        expiresAt: record.expiresAt.toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
    },

    async redeemStaffInvite({ workspaceId, code, callerUid, callerEmail, now = new Date() }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Target workspace not found.');
      const inv = invites.get(code.toUpperCase());
      if (!inv || inv.workspaceId !== workspaceId) {
        throw new BillingHttpError(404, 'Invite code not found.');
      }
      if (inv.email !== callerEmail.toLowerCase()) {
        throw new BillingHttpError(403, 'Invite belongs to another email.');
      }
      if (inv.status !== 'pending') {
        throw new BillingHttpError(409, 'Already redeemed.');
      }
      const activeStaff = activeStaffByWorkspace.get(workspaceId) || new Set<string>();
      const ents = entitlementsByWorkspace.get(workspaceId);
      const summary = computeWorkspaceBillingSummary(
        ws,
        activeStaff.size,
        0,
        now,
        undefined,
        ents
      );
      if (!summary.isPlanActive || activeStaff.size >= summary.totalAllowedStaff) {
        throw new BillingHttpError(403, 'Seat Limit Reached');
      }
      inv.status = 'accepted';
      activeStaff.add(callerUid);
      activeStaffByWorkspace.set(workspaceId, activeStaff);
      return {
        ok: true,
        workspaceId,
        code: inv.code,
        role: 'company_staff',
        redeemedByUid: callerUid,
      };
    },

    async redeemLicenseKey({ workspaceId, licenseKey, callerUid }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      if (ws.ownerId !== callerUid) {
        throw new BillingHttpError(403, 'Only Company Admins can redeem license keys.');
      }
      const lic = licenses.get(licenseKey.trim().toUpperCase());
      if (!lic) throw new BillingHttpError(404, 'Invalid license key.');
      if (lic.redeemedByWorkspaceId && lic.redeemedByWorkspaceId !== workspaceId) {
        throw new BillingHttpError(409, 'Already redeemed.');
      }
      ws.plan = lic.plan;
      ws.licenseStatus = 'active';
      ws.baseSeats = lic.seatsLimit;
      ws.licenseExpiresAt = null;
      lic.redeemedByWorkspaceId = workspaceId;
      return {
        ok: true,
        workspaceId,
        plan: lic.plan,
        licenseStatus: 'active',
        baseSeats: lic.seatsLimit,
        licenseExpiresAt: null,
      };
    },

    async transferWorkspaceOwnership({
      workspaceId,
      callerUid,
      newOwnerUid,
    }) {
      if (!newOwnerUid || newOwnerUid === callerUid) {
        throw new BillingHttpError(400, 'Select an active Company Staff member other than yourself.');
      }
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new BillingHttpError(404, 'Workspace not found.');
      if (ws.ownerId !== callerUid) {
        throw new BillingHttpError(403, 'Only the current Company Admin can transfer ownership.');
      }
      const staff = activeStaffByWorkspace.get(workspaceId) || new Set<string>();
      if (!staff.has(newOwnerUid)) {
        throw new BillingHttpError(
          400,
          'Target user must be an active Company Staff member of this workspace.'
        );
      }
      ws.ownerId = newOwnerUid;
      staff.delete(newOwnerUid);
      staff.add(callerUid);
      activeStaffByWorkspace.set(workspaceId, staff);
      auditLogs.push({
        workspaceId,
        action: 'OWNERSHIP_TRANSFERRED',
        entityType: 'workspace',
        entityId: workspaceId,
        metadata: {
          previousOwnerUid: callerUid,
          newOwnerUid,
        },
      });
      return {
        ok: true,
        workspaceId,
        previousOwnerUid: callerUid,
        newOwnerUid,
        newOwnerEmail: `${newOwnerUid}@acme.com`,
        newOwnerName: 'New Admin',
      };
    },
  };

  return {
    store,
    workspaces,
    activeStaffByWorkspace,
    entitlementsByWorkspace,
    invites,
    auditLogs,
    paymentLedger,
  };
}

function signWebhook(secretKey: Buffer, id: string, timestamp: string, rawBody: string) {
  const sig = crypto
    .createHmac('sha256', secretKey)
    .update(`${id}.${timestamp}.${rawBody}`, 'utf8')
    .digest('base64');
  return `v1,${sig}`;
}

describe('Dodo Payments Checkout, Webhooks, License Redemption & Owner-Excluded Seat Enforcement', () => {
  const verifyToken = async (token: string) => {
    if (token === 'admin-verified') {
      return {
        uid: 'admin_1',
        email: 'owner@acme.com',
        emailVerified: true,
        role: 'company_admin' as const,
      };
    }
    if (token === 'staff-verified') {
      return {
        uid: 'staff_1',
        email: 'rep@acme.com',
        emailVerified: true,
        role: 'company_staff' as const,
      };
    }
    if (token === 'admin-unverified') {
      return {
        uid: 'admin_1',
        email: 'owner@acme.com',
        emailVerified: false,
        role: 'company_admin' as const,
      };
    }
    return null;
  };

  it('enforces auth, admin role, and returns clean 503 when Dodo keys/products are unconfigured', async () => {
    const { store } = createInMemoryBillingStore();
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: { DODO_PAYMENTS_API_KEY: '', DODO_PRODUCT_STARTER: '' },
    });

    await request(app)
      .post('/api/billing/dodo/checkout')
      .send({ workspaceId: 'ws_unactivated', tier: 'starter' })
      .expect(401);

    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-unverified')
      .send({ workspaceId: 'ws_unactivated', tier: 'starter' })
      .expect(403);

    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer staff-verified')
      .send({ workspaceId: 'ws_unactivated', tier: 'starter' })
      .expect(403);

    const res503 = await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_unactivated', tier: 'starter' })
      .expect(503);

    expect(res503.body.error).toBe(
      'Online checkout is being activated. Please contact support.'
    );
  });

  it('creates Dodo checkout session with workspace metadata and return_url', async () => {
    const { store } = createInMemoryBillingStore();
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_PRODUCT_TEAM: 'pdt_team_live_1',
        DODO_PRODUCT_EXTRA_SEATS: 'pdt_seats_live_1',
        APP_BASE_URL: 'https://crm.example.com',
      },
      dodoFetch: async (url, init) => {
        capturedRequests.push({
          url: String(url),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            checkout_url: 'https://checkout.dodopayments.com/session/sess_99',
            session_id: 'sess_99',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    const planRes = await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_unactivated', tier: 'team', addonType: 'plan' })
      .expect(200);

    expect(planRes.body).toEqual({
      checkoutUrl: 'https://checkout.dodopayments.com/session/sess_99',
      sessionId: 'sess_99',
    });
    expect(capturedRequests[0].url).toBe('https://live.dodopayments.com/checkouts');
    expect(capturedRequests[0].body).toMatchObject({
      product_cart: [{ product_id: 'pdt_team_live_1', quantity: 1 }],
      return_url: 'https://crm.example.com/?billing=success',
      metadata: {
        workspaceId: 'ws_unactivated',
        tier: 'team',
        addonType: 'plan',
        baseSeats: '10',
        seatsToAdd: '0',
        durationDays: '730',
        purchaserUid: 'admin_1',
      },
    });

    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_starter', tier: 'starter', addonType: 'extra_seats' })
      .expect(200);

    // Dual-mount POST /api/billing/create-checkout endpoint accepts Bearer Firebase token and returns checkout_url & checkoutUrl
    await request(app)
      .post('/api/billing/create-checkout')
      .send({ workspaceId: 'ws_unactivated', tier: 'team' })
      .expect(401);

    const createCheckoutRes = await request(app)
      .post('/api/billing/create-checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_unactivated', tier: 'team', addonType: 'plan' })
      .expect(200);

    expect(createCheckoutRes.body).toEqual({
      checkout_url: 'https://checkout.dodopayments.com/session/sess_99',
      checkoutUrl: 'https://checkout.dodopayments.com/session/sess_99',
      sessionId: 'sess_99',
    });
  });

  it('verifies Dodo webhook HMAC, activates plans, increments extraSeats idempotently, and handles refunds', async () => {
    const rawKey = crypto.randomBytes(32);
    const whsecSecret = `whsec_${rawKey.toString('base64')}`;
    const { store, workspaces } = createInMemoryBillingStore();

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: { DODO_WEBHOOK_SECRET: whsecSecret },
    });

    const nowSec = String(Math.floor(Date.now() / 1000));
    const activateBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_100',
        metadata: {
          workspaceId: 'ws_unactivated',
          tier: 'team',
          addonType: 'plan',
          baseSeats: '10',
          durationDays: '0',
        },
      },
    });

    // Bad signature returns 401
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_bad')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', 'v1,invalid')
      .send(activateBody)
      .expect(401);

    // Valid activation activates workspace with 2-year access
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_activate_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_activate_1', nowSec, activateBody))
      .send(activateBody)
      .expect(200);

    expect(workspaces.get('ws_unactivated')).toMatchObject({
      plan: 'team',
      licenseStatus: 'active',
      baseSeats: 10,
      extraSeats: 0,
      licenseExpiresAt: null,
    });

    // Extra seats webhook increments extraSeats while keeping existing licenseExpiresAt
    const originalStarterExpiry = workspaces.get('ws_starter')!.licenseExpiresAt;
    const addonBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_200',
        metadata: {
          workspaceId: 'ws_starter',
          addonType: 'extra_seats',
          seatsToAdd: '5',
        },
      },
    });
    const addonSig = signWebhook(rawKey, 'evt_addon_1', nowSec, addonBody);

    const addonFirst = await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_addon_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', addonSig)
      .send(addonBody)
      .expect(200);
    expect(addonFirst.body.duplicate).toBe(false);
    expect(workspaces.get('ws_starter')?.extraSeats).toBe(5);
    expect(workspaces.get('ws_starter')?.licenseExpiresAt).toEqual(originalStarterExpiry);

    // Replay same webhook-id is idempotent and does NOT double-add seats
    const addonReplay = await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_addon_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', addonSig)
      .send(addonBody)
      .expect(200);
    expect(addonReplay.body.duplicate).toBe(true);
    expect(workspaces.get('ws_starter')?.extraSeats).toBe(5);

    // Refund suspends workspace and clears extraSeats
    const refundBody = JSON.stringify({
      type: 'refund.succeeded',
      data: { metadata: { workspaceId: 'ws_starter' } },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_refund_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_refund_1', nowSec, refundBody))
      .send(refundBody)
      .expect(200);

    expect(workspaces.get('ws_starter')?.licenseStatus).toBe('suspended');
    expect(workspaces.get('ws_starter')?.extraSeats).toBe(0);
  });

  it('enforces owner-excluded atomic seats without double-counting reserved invites', async () => {
    const { store, workspaces } = createInMemoryBillingStore();
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (token) => {
        if (token === 'admin') {
          return { uid: 'admin_1', email: 'owner@acme.com', emailVerified: true, role: 'company_admin' };
        }
        if (token.startsWith('rep')) {
          return {
            uid: token,
            email: `${token}@acme.com`,
            emailVerified: true,
            role: 'company_staff',
          };
        }
        return null;
      },
      billingStore: store,
      provisionStaffDriveFolder: async ({ memberUid }) => ({
        rootFolderId: 'drv_root_billing_test',
        folderId: `drv_folder_${memberUid}`,
        verified: true,
      }),
    });

    // Unactivated workspace cannot generate staff invites
    await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin')
      .send({ workspaceId: 'ws_unactivated', email: 'rep1@acme.com' })
      .expect(403);

    // ws_starter has 3 staff seats (owner excluded -> 3 reps allowed)
    const inv1 = await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin')
      .send({ workspaceId: 'ws_starter', email: 'rep1@acme.com' })
      .expect(201);
    const inv2 = await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin')
      .send({ workspaceId: 'ws_starter', email: 'rep2@acme.com' })
      .expect(201);
    const inv3 = await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin')
      .send({ workspaceId: 'ws_starter', email: 'rep3@acme.com' })
      .expect(201);

    // 4th pending invite exceeds 3 base seats
    const inv4 = await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin')
      .send({ workspaceId: 'ws_starter', email: 'rep4@acme.com' })
      .expect(403);
    expect(inv4.body.error).toContain('Seat Limit Reached');

    // All 3 reserved pending invites redeem cleanly (no double counting!)
    await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer rep1')
      .send({ workspaceId: 'ws_starter', code: inv1.body.invite.code })
      .expect(200);
    await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer rep2')
      .send({ workspaceId: 'ws_starter', code: inv2.body.invite.code })
      .expect(200);
    await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer rep3')
      .send({ workspaceId: 'ws_starter', code: inv3.body.invite.code })
      .expect(200);
  });

  it('builds 2-item Dodo product_cart for plan + extraSeatPackCount and handles plan-aware seat packs', async () => {
    const { store, workspaces } = createInMemoryBillingStore();
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const rawKey = crypto.randomBytes(32);
    const whsecSecret = `whsec_${rawKey.toString('base64')}`;

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_WEBHOOK_SECRET: whsecSecret,
        DODO_PRODUCT_TEAM: 'pdt_team_live_1',
        DODO_PRODUCT_CUSTOM: 'pdt_custom_live_1',
        DODO_PRODUCT_LIFETIME_ADDON_5: 'pdt_life_addon_5',
        DODO_PRODUCT_MONTHLY_ADDON_10: 'pdt_month_addon_10',
        APP_BASE_URL: 'https://crm.example.com',
      },
      dodoFetch: async (url, init) => {
        capturedRequests.push({
          url: String(url),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            checkout_url: 'https://checkout.dodopayments.com/session/sess_combo',
            session_id: 'sess_combo',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_unactivated',
        tier: 'team',
        addonType: 'plan',
        extraSeatPackCount: 5,
      })
      .expect(200);

    expect(capturedRequests[0].body).toMatchObject({
      product_cart: [
        { product_id: 'pdt_team_live_1', quantity: 1 },
        { product_id: 'pdt_life_addon_5', quantity: 1 },
      ],
      metadata: {
        workspaceId: 'ws_unactivated',
        tier: 'team',
        addonType: 'plan',
        baseSeats: '10',
        extraSeatsToAdd: '5',
        seatsToAdd: '5',
        durationDays: '730',
      },
    });

    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_unactivated',
        tier: 'custom',
        addonType: 'plan',
        extraSeatPackCount: 10,
      })
      .expect(200);

    expect(capturedRequests[1].body).toMatchObject({
      product_cart: [
        { product_id: 'pdt_custom_live_1', quantity: 1 },
        { product_id: 'pdt_month_addon_10', quantity: 1 },
      ],
      metadata: {
        tier: 'custom',
        extraSeatsToAdd: '10',
        durationDays: '30',
      },
    });

    const nowSec = String(Math.floor(Date.now() / 1000));
    const comboWebhook = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_combo_55',
        metadata: {
          workspaceId: 'ws_unactivated',
          tier: 'team',
          addonType: 'plan',
          baseSeats: '10',
          extraSeatsToAdd: '5',
          durationDays: '0',
        },
      },
    });

    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_combo_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_combo_1', nowSec, comboWebhook))
      .send(comboWebhook)
      .expect(200);

    expect(workspaces.get('ws_unactivated')).toMatchObject({
      plan: 'team',
      licenseStatus: 'active',
      baseSeats: 10,
      extraSeats: 5,
      lastPaymentId: 'pay_combo_55',
      licenseExpiresAt: null,
    });
    expect(workspaces.get('ws_unactivated')?.activatedAt).toBeInstanceOf(Date);
  });

  it('disables self-serve refunds unconditionally on both /api/billing/refund and /api/billing/dodo/refund', async () => {
    const { store, workspaces } = createInMemoryBillingStore();
    const refundRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
      },
      dodoFetch: async (url, init) => {
        refundRequests.push({
          url: String(url),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ refund_id: 'rfnd_123', status: 'succeeded' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    for (const route of ['/api/billing/dodo/refund', '/api/billing/refund']) {
      const res = await request(app)
        .post(route)
        .set('Authorization', 'Bearer admin-verified')
        .send({ workspaceId: 'ws_multiyear_recent' })
        .expect(403);

      expect(res.body).toMatchObject({
        code: 'SELF_SERVE_REFUNDS_DISABLED',
      });
      expect(String(res.body.error || '')).toMatch(/self-serve refunds are disabled/i);
    }

    expect(refundRequests).toHaveLength(0);
    expect(workspaces.get('ws_multiyear_recent')?.licenseStatus).toBe('active');
  });

  it('builds optimal multi-pack Dodo product_cart for arbitrary extraSeats (7, 9->10, 15) and credits exact seats in webhook', async () => {
    const { store, workspaces } = createInMemoryBillingStore();
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const rawKey = crypto.randomBytes(32);
    const whsecSecret = `whsec_${rawKey.toString('base64')}`;

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_WEBHOOK_SECRET: whsecSecret,
        DODO_PRODUCT_TEAM: 'pdt_team_live_1',
        DODO_PRODUCT_LIFETIME_ADDON_1: 'pdt_life_1',
        DODO_PRODUCT_LIFETIME_ADDON_5: 'pdt_life_5',
        DODO_PRODUCT_LIFETIME_ADDON_10: 'pdt_life_10',
        DODO_PRODUCT_MONTHLY_ADDON_1: 'pdt_month_1',
        DODO_PRODUCT_MONTHLY_ADDON_5: 'pdt_month_5',
        DODO_PRODUCT_MONTHLY_ADDON_10: 'pdt_month_10',
        APP_BASE_URL: 'https://crm.example.com',
      },
      dodoFetch: async (url, init) => {
        capturedRequests.push({
          url: String(url),
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            checkout_url: 'https://checkout.dodopayments.com/session/sess_stepper',
            session_id: 'sess_stepper',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    // Reject standalone extra_seats checkout with 0 seats
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_multiyear_recent',
        addonType: 'extra_seats',
        extraSeats: 0,
      })
      .expect(400);

    // 7 extra seats bundled on Small Team 2-Year Pass -> 1x5 + 2x1
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_unactivated',
        tier: 'team',
        addonType: 'plan',
        extraSeats: 7,
      })
      .expect(200);

    expect(capturedRequests[0].body).toMatchObject({
      product_cart: [
        { product_id: 'pdt_team_live_1', quantity: 1 },
        { product_id: 'pdt_life_5', quantity: 1 },
        { product_id: 'pdt_life_1', quantity: 2 },
      ],
      metadata: {
        extraSeatsToAdd: '7',
        seatsToAdd: '7',
      },
    });

    // 9 extra seats on Small Team 2-Year Pass -> auto-upgrades to 1x10 and passes extraSeatsToAdd: '10'
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_unactivated',
        tier: 'team',
        addonType: 'plan',
        extraSeats: 9,
      })
      .expect(200);

    expect(capturedRequests[1].body).toMatchObject({
      product_cart: [
        { product_id: 'pdt_team_live_1', quantity: 1 },
        { product_id: 'pdt_life_10', quantity: 1 },
      ],
      metadata: {
        extraSeatsToAdd: '10',
        seatsToAdd: '10',
      },
    });

    // Standalone 15 extra seats on active 30-Day Monthly pass -> 1x10 + 1x5 monthly packs
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_monthly_pass',
        addonType: 'extra_seats',
        extraSeats: 15,
      })
      .expect(200);

    expect(capturedRequests[2].body).toMatchObject({
      product_cart: [
        { product_id: 'pdt_month_10', quantity: 1 },
        { product_id: 'pdt_month_5', quantity: 1 },
      ],
      metadata: {
        addonType: 'extra_seats',
        extraSeatsToAdd: '15',
      },
    });

    // Webhook increments exact extraSeats while preserving monthly pass expiry
    const originalMonthlyExpiry = workspaces.get('ws_monthly_pass')!.licenseExpiresAt;
    const nowSec = String(Math.floor(Date.now() / 1000));
    const webhookBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_stepper_15',
        metadata: {
          workspaceId: 'ws_monthly_pass',
          addonType: 'extra_seats',
          extraSeatsToAdd: '15',
        },
      },
    });

    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_stepper_15')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_stepper_15', nowSec, webhookBody))
      .send(webhookBody)
      .expect(200);

    expect(workspaces.get('ws_monthly_pass')).toMatchObject({
      extraSeats: 16,
      lastPaymentId: 'pay_stepper_15',
    });
    expect(workspaces.get('ws_monthly_pass')?.licenseExpiresAt).toEqual(originalMonthlyExpiry);
  });

  it('blocks seat-reducing downgrade via POST /api/checkout with 409 SEAT_DOWNGRADE_BLOCKED unless extraSeats cover shortfall, and forwards Idempotency-Key', async () => {
    const { store, activeStaffByWorkspace, invites } = createInMemoryBillingStore();
    activeStaffByWorkspace.set('ws_monthly_pass', new Set(['s1', 's2', 's3', 's4']));
    invites.set('KST-PEND1', {
      id: 'inv_pend_1',
      code: 'KST-PEND1',
      email: 'pending@acme.com',
      workspaceId: 'ws_monthly_pass',
      status: 'pending',
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const forwardedHeaders: Array<Record<string, string>> = [];
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_PRODUCT_STARTER: 'pdt_starter_1y',
        DODO_PRODUCT_LIFETIME_ADDON_5: 'pdt_life_5',
        APP_BASE_URL: 'https://crm.example.com',
      },
      dodoFetch: async (_url, init) => {
        forwardedHeaders.push((init?.headers || {}) as Record<string, string>);
        return new Response(
          JSON.stringify({
            checkout_url: 'https://checkout.dodopayments.com/session/sess_idem',
            session_id: 'sess_idem',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    // 4 active + 1 pending = 5 invited members; downgrading to starter (3 seats) without extra seats -> 409
    const blockedRes = await request(app)
      .post('/api/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_monthly_pass',
        tier: 'starter',
        addonType: 'plan',
      })
      .expect(409);

    expect(blockedRes.body).toMatchObject({
      code: 'SEAT_DOWNGRADE_BLOCKED',
      invitedMembersCount: 5,
      planSeatsLimit: 3,
      extraSeatsNeeded: 2,
      error: 'You currently have 5 invited members, but your selected pass supports only 3 invites',
    });

    // Bundling +5 extra seats unblocks checkout and forwards Idempotency-Key
    const unblockedRes = await request(app)
      .post('/api/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .set('Idempotency-Key', 'chk_ws_monthly_starter_5seats')
      .send({
        workspaceId: 'ws_monthly_pass',
        tier: 'starter',
        addonType: 'plan',
        extraSeats: 5,
      })
      .expect(200);

    expect(unblockedRes.body.sessionId).toBe('sess_idem');
    expect(forwardedHeaders[0]['Idempotency-Key']).toBe('chk_ws_monthly_starter_5seats');
  });

  it('transfers workspace Company Admin ownership atomically to an active verified staff member via POST /api/workspaces/:workspaceId/transfer-ownership', async () => {
    const { store, workspaces, activeStaffByWorkspace, auditLogs } = createInMemoryBillingStore();
    activeStaffByWorkspace.set('ws_starter', new Set(['staff_1']));

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
    });

    // Unauthenticated and company_staff callers rejected
    await request(app)
      .post('/api/workspaces/ws_starter/transfer-ownership')
      .send({ newOwnerUid: 'staff_1' })
      .expect(401);

    await request(app)
      .post('/api/workspaces/ws_starter/transfer-ownership')
      .set('Authorization', 'Bearer staff-verified')
      .send({ newOwnerUid: 'staff_1' })
      .expect(403);

    // Self-transfer and non-member target rejected
    await request(app)
      .post('/api/workspaces/ws_starter/transfer-ownership')
      .set('Authorization', 'Bearer admin-verified')
      .send({ newOwnerUid: 'admin_1' })
      .expect(400);

    await request(app)
      .post('/api/workspaces/ws_starter/transfer-ownership')
      .set('Authorization', 'Bearer admin-verified')
      .send({ newOwnerUid: 'outsider_99' })
      .expect(400);

    // Valid transfer swaps ownerId & logs OWNERSHIP_TRANSFERRED
    const transferRes = await request(app)
      .post('/api/workspaces/ws_starter/transfer-ownership')
      .set('Authorization', 'Bearer admin-verified')
      .send({ newOwnerUid: 'staff_1' })
      .expect(200);

    expect(transferRes.body).toMatchObject({
      ok: true,
      workspaceId: 'ws_starter',
      previousOwnerUid: 'admin_1',
      newOwnerUid: 'staff_1',
    });
    expect(workspaces.get('ws_starter')?.ownerId).toBe('staff_1');
    expect(activeStaffByWorkspace.get('ws_starter')?.has('admin_1')).toBe(true);
    expect(activeStaffByWorkspace.get('ws_starter')?.has('staff_1')).toBe(false);
    expect(auditLogs).toContainEqual(
      expect.objectContaining({
        workspaceId: 'ws_starter',
        action: 'OWNERSHIP_TRANSFERRED',
        metadata: { previousOwnerUid: 'admin_1', newOwnerUid: 'staff_1' },
      })
    );

    // Former owner can no longer transfer ownership afterward
    await request(app)
      .post('/api/workspaces/ws_starter/transfer-ownership')
      .set('Authorization', 'Bearer admin-verified')
      .send({ newOwnerUid: 'staff_2' })
      .expect(403);
  });

  it('queues subsequent passes without leaking seats, supports checkout & post-purchase overrides, surgical multi-year refunds, and 5-day grace / excess-seat continuity', async () => {
    const {
      store,
      workspaces,
      activeStaffByWorkspace,
      entitlementsByWorkspace,
      auditLogs,
    } = createInMemoryBillingStore();
    const rawKey = crypto.randomBytes(32);
    const whsecSecret = `whsec_${rawKey.toString('base64')}`;
    const capturedCheckouts: Array<{ metadata: Record<string, string>; product_cart: unknown[] }> = [];

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_WEBHOOK_SECRET: whsecSecret,
        DODO_PRODUCT_CUSTOM: 'pdt_custom_1',
        DODO_PRODUCT_TEAM: 'pdt_team_1',
        DODO_PRODUCT_LIFETIME_ADDON_5: 'pdt_life_5',
        DODO_PRODUCT_MONTHLY_ADDON_5: 'pdt_month_5',
        APP_BASE_URL: 'https://crm.example.com',
      },
      dodoFetch: async (url, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        if (String(url).includes('/refunds')) {
          return new Response(
            JSON.stringify({ refund_id: 'rfnd_surgical_1', status: 'succeeded' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        capturedCheckouts.push({
          metadata: (body.metadata || {}) as Record<string, string>,
          product_cart: (body.product_cart || []) as unknown[],
        });
        return new Response(
          JSON.stringify({
            checkout_url: 'https://checkout.dodopayments.com/session/sess_q',
            session_id: 'sess_q',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    // 1) Checkout includes overrideCurrentPass flag & dual-category billingCategory metadata
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_monthly_pass',
        tier: 'team',
        addonType: 'plan',
        overrideCurrentPass: true,
      })
      .expect(200);
    expect(capturedCheckouts[0].metadata.overrideCurrentPass).toBe('true');

    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_monthly_pass',
        addonType: 'extra_seats',
        extraSeats: 5,
        billingCategory: 'multi_year',
      })
      .expect(200);
    expect(capturedCheckouts[1].product_cart).toEqual([
      { product_id: 'pdt_life_5', quantity: 1 },
    ]);
    expect(capturedCheckouts[1].metadata.billingCategory).toBe('multi_year');

    // 2) Webhook queueing: active 30-Day Pass (5 base + 1 monthly extra) receives queued Small Team Pass (10 seats)
    const nowSec = String(Math.floor(Date.now() / 1000));
    const queueTeamBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_queued_team_1',
        metadata: {
          workspaceId: 'ws_monthly_pass',
          tier: 'team',
          addonType: 'plan',
          baseSeats: '10',
          durationDays: '730',
          overrideCurrentPass: 'false',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_q_team_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_q_team_1', nowSec, queueTeamBody))
      .send(queueTeamBody)
      .expect(200);

    // Base seats must remain strictly 5 (NO early seat leakage from queued Team Pass)
    expect(workspaces.get('ws_monthly_pass')?.plan).toBe('custom');
    expect(workspaces.get('ws_monthly_pass')?.baseSeats).toBe(5);
    expect(workspaces.get('ws_monthly_pass')?.extraSeats).toBe(1);
    const queuedPass = entitlementsByWorkspace
      .get('ws_monthly_pass')
      ?.find((e) => e.paymentId === 'pay_queued_team_1');
    expect(queuedPass?.status).toBe('scheduled');

    // 3) Purchase standalone multi_year extra seats (+5) while monthly is active -> locked to queued Team Pass!
    const multiSeatBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_extra_my_5',
        metadata: {
          workspaceId: 'ws_monthly_pass',
          addonType: 'extra_seats',
          extraSeatsToAdd: '5',
          billingCategory: 'multi_year',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_q_seat_my')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_q_seat_my', nowSec, multiSeatBody))
      .send(multiSeatBody)
      .expect(200);

    // Active extra seats stay 1 (only monthly seat applies right now)
    expect(workspaces.get('ws_monthly_pass')?.extraSeats).toBe(1);

    // 4) Override-pass endpoint enforces Company Admin RBAC and promotes queued Team Pass immediately
    await request(app)
      .post('/api/billing/override-pass')
      .send({ workspaceId: 'ws_monthly_pass', entitlementId: String(queuedPass?.entitlementId) })
      .expect(401);
    await request(app)
      .post('/api/billing/override-pass')
      .set('Authorization', 'Bearer staff-verified')
      .send({ workspaceId: 'ws_monthly_pass', entitlementId: String(queuedPass?.entitlementId) })
      .expect(403);

    const overrideRes = await request(app)
      .post('/api/billing/override-pass')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_monthly_pass', entitlementId: String(queuedPass?.entitlementId) })
      .expect(200);

    expect(overrideRes.body).toMatchObject({
      ok: true,
      workspaceId: 'ws_monthly_pass',
      planId: 'team',
      baseSeats: 10,
      extraSeats: 5, // Multi-year +5 seats now active, monthly +1 did NOT carry over!
    });
    expect(auditLogs).toContainEqual(
      expect.objectContaining({ workspaceId: 'ws_monthly_pass', action: 'PASS_OVERRIDDEN' })
    );

    // 5) Top-of-Queue Refund Rule: queueing Starter Pass behind active Team Pass blocks Team Pass refund until Starter is refunded
    const queueStarterBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_queued_starter_2',
        metadata: {
          workspaceId: 'ws_monthly_pass',
          tier: 'starter',
          addonType: 'plan',
          baseSeats: '3',
          durationDays: '365',
          overrideCurrentPass: 'false',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_q_starter_2')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_q_starter_2', nowSec, queueStarterBody))
      .send(queueStarterBody)
      .expect(200);

    // Self-serve refund endpoint is disabled (403) even for active or queued passes
    const disabledRefundRes = await request(app)
      .post('/api/billing/refund')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_monthly_pass',
        paymentId: 'pay_queued_team_1',
        entitlementId: String(queuedPass?.entitlementId),
      })
      .expect(403);
    expect(disabledRefundRes.body.code).toBe('SELF_SERVE_REFUNDS_DISABLED');

    const queuedStarterEnt = entitlementsByWorkspace
      .get('ws_monthly_pass')
      ?.find((e) => e.paymentId === 'pay_queued_starter_2');
    const disabledTopRefundRes = await request(app)
      .post('/api/billing/refund')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_monthly_pass',
        paymentId: 'pay_queued_starter_2',
        entitlementId: String(queuedStarterEnt?.entitlementId),
      })
      .expect(403);
    expect(disabledTopRefundRes.body.code).toBe('SELF_SERVE_REFUNDS_DISABLED');

    // 6) Excess-seat protection: 9 active staff on an 8-seat Starter + 5 pass preserved intact, new invite blocked cleanly
    workspaces.set('ws_excess_starter', {
      id: 'ws_excess_starter',
      ownerId: 'admin_1',
      name: 'Excess Starter Workspace',
      plan: 'starter',
      licenseStatus: 'active',
      baseSeats: 3,
      extraSeats: 5,
      licenseExpiresAt: new Date(Date.now() + 300 * 86_400_000),
      activatedAt: new Date(Date.now() - 10 * 86_400_000),
      lastPaymentId: 'pay_excess_starter',
      suspended: false,
    });
    activeStaffByWorkspace.set(
      'ws_excess_starter',
      new Set(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'])
    );
    const excessInviteRes = await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_excess_starter', email: 'rep10@acme.com' })
      .expect(403);
    expect(excessInviteRes.body.error).toContain('Seat Limit Reached');
    expect(activeStaffByWorkspace.get('ws_excess_starter')?.size).toBe(9);

    // 7) 5-Day Grace Period vs Post-Grace Lock + Sync Endpoint
    const graceWs: BillingWorkspaceRecord = {
      id: 'ws_grace',
      ownerId: 'admin_1',
      name: 'Grace Workspace',
      plan: 'custom',
      licenseStatus: 'active',
      baseSeats: 5,
      extraSeats: 0,
      licenseExpiresAt: new Date(Date.now() - 2 * 86_400_000),
      licenseGraceEndsAt: new Date(Date.now() + 3 * 86_400_000),
      activatedAt: new Date(Date.now() - 32 * 86_400_000),
      lastPaymentId: 'pay_grace_1',
      suspended: false,
    };
    workspaces.set('ws_grace', graceWs);
    activeStaffByWorkspace.set('ws_grace', new Set(['staff_1']));

    // Invites still succeed inside 5-day grace window
    await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_grace', email: 'grace_rep@acme.com' })
      .expect(201);

    // Ownership transfer during grace preserves staff continuity and sync recalculates cleanly
    await request(app)
      .post('/api/workspaces/ws_grace/transfer-ownership')
      .set('Authorization', 'Bearer admin-verified')
      .send({ newOwnerUid: 'staff_1' })
      .expect(200);

    // Advance past 5-day grace window -> sync marks workspace expired and blocks new invites (403)
    graceWs.licenseExpiresAt = new Date(Date.now() - 7 * 86_400_000);
    graceWs.licenseGraceEndsAt = new Date(Date.now() - 2 * 86_400_000);
    const graceEnt = entitlementsByWorkspace.get('ws_grace')?.[0];
    if (graceEnt) {
      graceEnt.expiresAt = graceWs.licenseExpiresAt;
      graceEnt.graceEndsAt = graceWs.licenseGraceEndsAt;
    }

    const syncAfterGrace = await request(app)
      .post('/api/billing/sync-entitlements')
      .set('Authorization', 'Bearer staff-verified')
      .send({ workspaceId: 'ws_grace' })
      .expect(200);
    expect(syncAfterGrace.body.licenseStatus).toBe('expired');
    expect(syncAfterGrace.body.ok).toBe(true);
    expect(syncAfterGrace.body.workspace).toBeDefined();
    expect(Array.isArray(syncAfterGrace.body.entitlements)).toBe(true);

    await request(app)
      .post('/api/invites/create')
      .set('Authorization', 'Bearer staff-verified')
      .send({ workspaceId: 'ws_grace', email: 'post_grace@acme.com' })
      .expect(403);
  });

  it('POST /api/billing/refund returns 403 SELF_SERVE_REFUNDS_DISABLED without calling Dodo', async () => {
    const { store, workspaces } = createInMemoryBillingStore();
    let dodoCalled = false;
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
      },
      dodoFetch: async () => {
        dodoCalled = true;
        return new Response(JSON.stringify({ message: 'Should not be called.' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const res = await request(app)
      .post('/api/billing/refund')
      .set('Authorization', 'Bearer admin-verified')
      .send({ workspaceId: 'ws_multiyear_recent' })
      .expect(403);

    expect(dodoCalled).toBe(false);
    expect(res.body.code).toBe('SELF_SERVE_REFUNDS_DISABLED');
    expect(res.body.ok).toBeUndefined();
    expect(workspaces.get('ws_multiyear_recent')?.licenseStatus).toBe('active');
  });

  it('closes all preceding passes while preserving category-pooled extra seats onto Pass 101+, logs Overridden ledger rows, keeps extra seats on pass refund, and cancels queued packs cleanly', async () => {
    const { store, workspaces, entitlementsByWorkspace, auditLogs, paymentLedger } =
      createInMemoryBillingStore();
    const rawKey = crypto.randomBytes(32);
    const whsecSecret = `whsec_${rawKey.toString('base64')}`;
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const sessionSecret = 'test-master-session-secret-32-bytes-min';

    const app = await createApp({
      enableVite: false,
      billingStore: store,
      masterTotpSecret: totpSecret,
      masterSessionSecret: sessionSecret,
      verifyMasterToken: async (tok) =>
        tok === 'master-verified'
          ? {
              uid: 'master_1',
              email: 'alanricky111@gmail.com',
              emailVerified: true,
              admin: true,
            }
          : verifyToken(tok),
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_WEBHOOK_SECRET: whsecSecret,
      },
      dodoFetch: async (url) => {
        if (String(url).includes('/refunds')) {
          return new Response(
            JSON.stringify({ refund_id: 'rfnd_keep_seats_1', status: 'succeeded' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      },
    });

    // Queue Pass 2 (Team + 16 multi_year extra seats), Pass 3 (Enterprise 100 seats), and Pass 4 (Starter) behind Pass 1 (ws_starter)
    const nowSec = String(Math.floor(Date.now() / 1000));
    const webhookEvents = [
      {
        id: 'evt_ov_p2',
        body: JSON.stringify({
          type: 'payment.succeeded',
          data: {
            payment_id: 'pay_ov_p2',
            metadata: {
              workspaceId: 'ws_starter',
              tier: 'team',
              addonType: 'plan',
              baseSeats: '10',
              extraSeatsToAdd: '16',
              durationDays: '730',
              overrideCurrentPass: 'false',
            },
          },
        }),
      },
      {
        id: 'evt_ov_p3',
        body: JSON.stringify({
          type: 'payment.succeeded',
          data: {
            payment_id: 'pay_ov_p3',
            metadata: {
              workspaceId: 'ws_starter',
              tier: 'enterprise',
              addonType: 'plan',
              baseSeats: '100',
              durationDays: '730',
              overrideCurrentPass: 'false',
            },
          },
        }),
      },
      {
        id: 'evt_ov_p4',
        body: JSON.stringify({
          type: 'payment.succeeded',
          data: {
            payment_id: 'pay_ov_p4',
            metadata: {
              workspaceId: 'ws_starter',
              tier: 'starter',
              addonType: 'plan',
              baseSeats: '3',
              durationDays: '365',
              overrideCurrentPass: 'false',
            },
          },
        }),
      },
    ];

    for (const evt of webhookEvents) {
      await request(app)
        .post('/api/webhooks/dodo')
        .set('Content-Type', 'application/json')
        .set('webhook-id', evt.id)
        .set('webhook-timestamp', nowSec)
        .set('webhook-signature', signWebhook(rawKey, evt.id, nowSec, evt.body))
        .send(evt.body)
        .expect(200);
    }

    const entsBefore = entitlementsByWorkspace.get('ws_starter') || [];
    const pass2 = entsBefore.find((e) => e.paymentId === 'pay_ov_p2' && e.kind === 'pass')!;
    const seat2 = entsBefore.find((e) => e.paymentId === 'pay_ov_p2' && e.kind === 'extra_seats')!;
    const pass3 = entsBefore.find((e) => e.paymentId === 'pay_ov_p3' && e.kind === 'pass')!;
    const pass4 = entsBefore.find((e) => e.paymentId === 'pay_ov_p4' && e.kind === 'pass')!;

    // Override directly to Pass 3 (Enterprise) -> Pass 1 & Pass 2 close ('overridden'), ledger logs 2 Overridden entries, and Pass 2's 16 multi_year extra seats pool onto Pass 3!
    const overrideRes = await request(app)
      .post('/api/billing/override-pass')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_starter',
        entitlementId: pass3.entitlementId,
      })
      .expect(200);

    expect(overrideRes.body).toMatchObject({
      ok: true,
      planId: 'enterprise',
      baseSeats: 100,
      extraSeats: 16,
      closedCount: 2,
    });
    expect(workspaces.get('ws_starter')).toMatchObject({
      plan: 'enterprise',
      baseSeats: 100,
      extraSeats: 16,
    });
    const entsAfterOverride = entitlementsByWorkspace.get('ws_starter') || [];
    expect(entsAfterOverride.find((e) => e.entitlementId === pass2.entitlementId)?.status).toBe('overridden');
    expect(entsAfterOverride.find((e) => e.entitlementId === seat2.entitlementId)?.status).toBe('active');
    expect(entsAfterOverride.find((e) => e.entitlementId === pass4.entitlementId)?.status).toBe('scheduled');
    const overrideLedgerRows = paymentLedger.filter(
      (p) => p.workspaceId === 'ws_starter' && p.kind === 'override' && p.status === 'overridden'
    );
    expect(overrideLedgerRows).toHaveLength(2);
    expect(overrideLedgerRows.every((r) => r.amountCents === 0)).toBe(true);

    // Master Admin authenticates 2FA and cancels queued Pass 4 cleanly without disturbing active Enterprise Pass 3 or pooled extra seats
    const baseNow = Date.now();
    const verifyRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-verified')
      .send({ totpCode: generateTotpCode(totpSecret, baseNow - 30_000) })
      .expect(200);
    const masterCookie = verifyRes.headers['set-cookie']?.[0] || '';

    // Active pass cannot be cancelled via queued cancel endpoint (409)
    await request(app)
      .post(`/api/master/workspaces/ws_starter/entitlements/${encodeURIComponent(String(pass3.entitlementId))}/cancel`)
      .set('Cookie', masterCookie)
      .send({ totpCode: generateTotpCode(totpSecret, baseNow) })
      .expect(409);

    // Queued Pass 4 cancels cleanly -> status 'cancelled', Enterprise stays active with pooled seats
    const cancelRes = await request(app)
      .post(`/api/master/workspaces/ws_starter/entitlements/${encodeURIComponent(String(pass4.entitlementId))}/cancel`)
      .set('Cookie', masterCookie)
      .send({
        totpCode: generateTotpCode(totpSecret, baseNow + 30_000),
        reason: 'Customer requested queue cleanup',
      })
      .expect(200);

    expect(cancelRes.body).toMatchObject({
      ok: true,
      cancelledEntitlementId: pass4.entitlementId,
      planId: 'enterprise',
      extraSeats: 16,
      scheduledCount: 0,
    });
    expect(
      entitlementsByWorkspace.get('ws_starter')?.find((e) => e.entitlementId === pass4.entitlementId)?.status
    ).toBe('cancelled');
    expect(auditLogs).toContainEqual(
      expect.objectContaining({
        workspaceId: 'ws_starter',
        action: 'PASS_CANCELLED',
        entityId: String(pass4.entitlementId),
      })
    );

    // Refunding a pass with bundled extra_seats in same paymentId leaves those extra_seats intact on remaining category pass!
    const teamWithBundledSeatsBody = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_team_bundled_20',
        metadata: {
          workspaceId: 'ws_starter',
          tier: 'team',
          addonType: 'plan',
          baseSeats: '10',
          extraSeatsToAdd: '20',
          durationDays: '730',
          overrideCurrentPass: 'false',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'evt_team_bundled_20')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signWebhook(rawKey, 'evt_team_bundled_20', nowSec, teamWithBundledSeatsBody))
      .send(teamWithBundledSeatsBody)
      .expect(200);

    const bundledTeamPass = entitlementsByWorkspace
      .get('ws_starter')
      ?.find((e) => e.paymentId === 'pay_team_bundled_20' && e.kind === 'pass')!;
    const bundledTeamSeats = entitlementsByWorkspace
      .get('ws_starter')
      ?.find((e) => e.paymentId === 'pay_team_bundled_20' && e.kind === 'extra_seats')!;

    const refundTeamBundledRes = await request(app)
      .post('/api/billing/refund')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_starter',
        paymentId: 'pay_team_bundled_20',
        entitlementId: bundledTeamPass.entitlementId,
      })
      .expect(403);

    expect(refundTeamBundledRes.body.code).toBe('SELF_SERVE_REFUNDS_DISABLED');
    expect(
      entitlementsByWorkspace
        .get('ws_starter')
        ?.find((e) => e.entitlementId === bundledTeamSeats.entitlementId)?.status
    ).toBe('active');
  });

  it('validates AI Request Pack checkout (ai_5 / ai_10 / ai_15), emits descriptive 400 errors, and includes required Dodo metadata', async () => {
    const { store } = createInMemoryBillingStore();
    const capturedBodies: Array<Record<string, unknown>> = [];

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: verifyToken,
      billingStore: store,
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_live_secret_123',
        DODO_PRODUCT_AI_5: 'prod_ai_5_test',
        DODO_PRODUCT_AI_10: 'prod_ai_10_test',
        DODO_PRODUCT_AI_15: 'prod_ai_15_test',
      },
      dodoFetch: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            session_id: 'cs_ai_pack_1',
            checkout_url: 'https://checkout.dodopayments.com/session/cs_ai_pack_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    // Missing workspaceId returns descriptive 400 error JSON
    const missingWsRes = await request(app)
      .post('/api/billing/create-checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        addonType: 'ai_credits',
        aiPackId: 'ai_10',
        targetUserId: 'admin_1',
      })
      .expect(400);
    expect(missingWsRes.body.error).toMatch(/workspace/i);

    // Invalid aiPackId returns descriptive 400 error JSON
    const badPackRes = await request(app)
      .post('/api/billing/create-checkout')
      .set('Authorization', 'Bearer admin-verified')
      .send({
        workspaceId: 'ws_starter',
        addonType: 'ai_credits',
        aiPackId: 'ai_999',
        targetUserId: 'admin_1',
      })
      .expect(400);
    expect(badPackRes.body.error).toMatch(/ai_5.*ai_10.*ai_15/i);

    // Valid requests for all three packs send exact product IDs and dual-key metadata
    const expectedPacks = [
      { id: 'ai_5', productId: 'prod_ai_5_test', credits: '100' },
      { id: 'ai_10', productId: 'prod_ai_10_test', credits: '250' },
      { id: 'ai_15', productId: 'prod_ai_15_test', credits: '400' },
    ];
    for (const pack of expectedPacks) {
      const okRes = await request(app)
        .post('/api/billing/create-checkout')
        .set('Authorization', 'Bearer admin-verified')
        .send({
          workspaceId: 'ws_starter',
          addonType: 'ai_credits',
          aiPackId: pack.id,
          targetUserId: 'admin_1',
        })
        .expect(200);
      expect(okRes.body.checkoutUrl).toBe('https://checkout.dodopayments.com/session/cs_ai_pack_1');
    }

    expect(capturedBodies).toHaveLength(3);
    expectedPacks.forEach((pack, i) => {
      expect(capturedBodies[i].product_cart).toEqual([{ product_id: pack.productId, quantity: 1 }]);
      expect(capturedBodies[i].metadata).toMatchObject({
        workspaceId: 'ws_starter',
        uid: 'admin_1',
        aiPackId: pack.id,
        credits: pack.credits,
        targetUserId: 'admin_1',
        requestsGranted: pack.credits,
        addonType: 'ai_credits',
      });
    });
  });
});


