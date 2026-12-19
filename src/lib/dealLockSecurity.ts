import {
  Activity,
  DEFAULT_PIPELINES,
  Deal,
  DealOutcomeEvent,
  PipelineDefinition,
  WorkspaceBackupSnapshot,
} from '../types/crm';

export type DealLockErrorCode =
  | 'DEAL_LOCKED'
  | 'FORBIDDEN'
  | 'INVALID_REOPEN_STAGE'
  | 'HISTORY_TAMPERED'
  | 'INVALID_MEETING_URL'
  | 'BYOS_CONFLICT';

export class DealLockError extends Error {
  status: number;
  code: DealLockErrorCode;

  constructor(status: number, code: DealLockErrorCode, message: string) {
    super(message);
    this.name = 'DealLockError';
    this.status = status;
    this.code = code;
  }
}

export function isClosedDealStatus(status: string | undefined | null): boolean {
  return status === 'Won' || status === 'Lost';
}

/**
 * Existing ownership semantics only:
 * - Company Admin (including master_admin platform oversight) may reopen any workspace deal.
 * - A staff member who is the authoritative deal owner (`deal.ownerId === uid`) may reopen their own deal.
 * - Collaborators (`sharedWithUids`) who are not the owner may NOT reopen a closed deal.
 */
export function canReopenDeal(
  ctx: { uid: string | null | undefined; isCompanyAdmin: boolean },
  deal: Pick<Deal, 'ownerId' | 'status'> | null | undefined
): boolean {
  if (!deal) return false;
  if (ctx.isCompanyAdmin) return true;
  if (!ctx.uid) return false;
  return Boolean(deal.ownerId) && deal.ownerId === ctx.uid;
}

export function getPipelineForDeal(
  pipelineId: string | undefined,
  pipelines: PipelineDefinition[] | undefined
): PipelineDefinition | null {
  const list = Array.isArray(pipelines) && pipelines.length > 0 ? pipelines : DEFAULT_PIPELINES;
  return list.find((p) => p.id === pipelineId) || list[0] || null;
}

export function resolveReopenStage(
  deal: Pick<Deal, 'pipelineId' | 'lastOpenStage' | 'outcomeHistory'>,
  pipelines: PipelineDefinition[] | undefined
): { stage: string; probability: number } | null {
  const pipeline = getPipelineForDeal(deal.pipelineId, pipelines);
  if (!pipeline || !Array.isArray(pipeline.stages) || pipeline.stages.length === 0) {
    return null;
  }
  const openStages = pipeline.stages.filter((s) => s.kind === 'open');
  if (openStages.length === 0) {
    return null;
  }

  // 1. Prefer explicitly recorded lastOpenStage if it is a valid open stage in this pipeline
  const candidateLast = (deal.lastOpenStage || '').trim();
  if (candidateLast) {
    const matched = openStages.find((s) => s.stage === candidateLast);
    if (matched) {
      return { stage: matched.stage, probability: matched.defaultProbability };
    }
  }

  // 2. Fallback to the most recent outcomeHistory entry with a valid previousOpenStage
  if (Array.isArray(deal.outcomeHistory)) {
    for (let i = deal.outcomeHistory.length - 1; i >= 0; i--) {
      const prev = (deal.outcomeHistory[i]?.previousOpenStage || '').trim();
      if (!prev) continue;
      const matched = openStages.find((s) => s.stage === prev);
      if (matched) {
        return { stage: matched.stage, probability: matched.defaultProbability };
      }
    }
  }

  // 3. Safe legacy fallback: first open stage in the deal's pipeline
  const firstOpen = openStages[0];
  return { stage: firstOpen.stage, probability: firstOpen.defaultProbability };
}

export function sanitizeMeetingUrl(
  rawUrl: string | undefined | null
): { valid: boolean; normalizedUrl: string; reason?: string } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return { valid: true, normalizedUrl: '' };
  }
  if (/[\s<>]/.test(trimmed)) {
    return { valid: false, normalizedUrl: '', reason: 'Meeting link cannot contain spaces or angle brackets.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        valid: false,
        normalizedUrl: '',
        reason: 'Meeting link must start with https:// or http://.',
      };
    }
    if (!parsed.hostname) {
      return { valid: false, normalizedUrl: '', reason: 'Meeting link must include a valid host.' };
    }
    return { valid: true, normalizedUrl: parsed.toString() };
  } catch {
    return {
      valid: false,
      normalizedUrl: '',
      reason: 'Enter a valid URL starting with https:// or http://.',
    };
  }
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

function stringListEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = Array.isArray(a) ? [...a].sort() : [];
  const right = Array.isArray(b) ? [...b].sort() : [];
  return left.length === right.length && left.every((val, idx) => val === right[idx]);
}

function hasDealBusinessMutation(prev: Deal, next: Deal): boolean {
  if ((prev.title || '') !== (next.title || '')) return true;
  if ((prev.pipelineId || '') !== (next.pipelineId || '')) return true;
  if ((prev.companyId || '') !== (next.companyId || '')) return true;
  if ((prev.companyName || '') !== (next.companyName || '')) return true;
  if ((prev.contactId || '') !== (next.contactId || '')) return true;
  if ((prev.contactName || '') !== (next.contactName || '')) return true;
  if (Number(prev.value || 0) !== Number(next.value || 0)) return true;
  if ((prev.currencyCode || '') !== (next.currencyCode || '')) return true;
  if ((prev.stage || '') !== (next.stage || '')) return true;
  if (Number(prev.probability || 0) !== Number(next.probability || 0)) return true;
  if ((prev.status || '') !== (next.status || '')) return true;
  if ((prev.priority || '') !== (next.priority || '')) return true;
  if ((prev.expectedCloseDate || '') !== (next.expectedCloseDate || '')) return true;
  if ((prev.source || '') !== (next.source || '')) return true;
  if ((prev.lostReason || '') !== (next.lostReason || '')) return true;
  if ((prev.notes || '') !== (next.notes || '')) return true;
  if ((prev.ownerId || '') !== (next.ownerId || '')) return true;
  if ((prev.deletedAt || null) !== (next.deletedAt || null)) return true;
  if (!stringListEqual(prev.sharedWithUids, next.sharedWithUids)) return true;
  if (stableJson(prev.customValues || {}) !== stableJson(next.customValues || {})) return true;
  return false;
}

function hasNonStageMutationOnReopen(prev: Deal, next: Deal): boolean {
  if ((prev.title || '') !== (next.title || '')) return true;
  if ((prev.pipelineId || '') !== (next.pipelineId || '')) return true;
  if ((prev.companyId || '') !== (next.companyId || '')) return true;
  if ((prev.contactId || '') !== (next.contactId || '')) return true;
  if (Number(prev.value || 0) !== Number(next.value || 0)) return true;
  if ((prev.currencyCode || '') !== (next.currencyCode || '')) return true;
  if ((prev.ownerId || '') !== (next.ownerId || '')) return true;
  if ((prev.deletedAt || null) !== (next.deletedAt || null)) return true;
  return false;
}

function validateHistoryAppendOnly(
  existingHistory: DealOutcomeEvent[] | undefined,
  incomingHistory: DealOutcomeEvent[] | undefined,
  dealId: string
): DealOutcomeEvent[] {
  const prev = Array.isArray(existingHistory) ? existingHistory : [];
  const next = Array.isArray(incomingHistory) ? incomingHistory : [];
  if (prev.length === 0) return [];

  if (next.length < prev.length) {
    throw new DealLockError(
      409,
      'HISTORY_TAMPERED',
      `Deal "${dealId}" outcome history is append-only and cannot be truncated.`
    );
  }

  for (let i = 0; i < prev.length; i++) {
    const p = prev[i];
    const n = next[i];
    if (
      !n ||
      p.id !== n.id ||
      p.action !== n.action ||
      p.outcome !== n.outcome ||
      p.stage !== n.stage ||
      (p.previousOpenStage || '') !== (n.previousOpenStage || '') ||
      p.actorUid !== n.actorUid ||
      p.timestamp !== n.timestamp
    ) {
      throw new DealLockError(
        409,
        'HISTORY_TAMPERED',
        `Deal "${dealId}" outcome history is immutable and cannot be rewritten.`
      );
    }
  }
  return prev.map((ev) => ({ ...ev }));
}

function makeOutcomeEventId(action: 'closed' | 'reopened', dealId: string, nowIso: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `evt_${action}_${dealId.slice(-8)}_${Date.parse(nowIso) || Date.now()}_${rand}`;
}

export interface DealSecurityActor {
  uid: string;
  name: string;
  role: 'company_admin' | 'company_staff' | 'master_admin' | 'admin_staff' | string;
  isMaster?: boolean;
}

export function validateAndReconcileSnapshotDealSecurity(params: {
  workspaceId: string;
  existingSnapshot: WorkspaceBackupSnapshot | null;
  incomingSnapshot: WorkspaceBackupSnapshot;
  actor: DealSecurityActor;
  nowIso?: string;
}): WorkspaceBackupSnapshot {
  const { workspaceId, existingSnapshot, incomingSnapshot, actor } = params;
  const nowIso = params.nowIso || new Date().toISOString();
  const isCompanyAdmin = actor.role === 'company_admin' || Boolean(actor.isMaster);
  const isAssignedStaff =
    !isCompanyAdmin && existingSnapshot?.workspace?.staffVisibilityMode === 'assigned';

  let snapshotToPersist: WorkspaceBackupSnapshot = {
    ...incomingSnapshot,
    workspace: {
      ...incomingSnapshot.workspace,
      id: workspaceId,
    },
  };

  // Preserve workspace owner settings & hidden records for company_staff
  if (existingSnapshot && !isCompanyAdmin) {
    snapshotToPersist.workspace = {
      ...existingSnapshot.workspace,
      id: workspaceId,
    };
    if (isAssignedStaff) {
      const mergeArray = <
        T extends { id?: string; ownerId?: string; assignedToUid?: string; sharedWithUids?: string[] }
      >(
        existingArr: T[] | undefined,
        incomingArr: T[] | undefined
      ): T[] => {
        const incomingIds = new Set((incomingArr || []).map((r) => r.id).filter(Boolean));
        const preservedHidden = (existingArr || []).filter((rec) => {
          const isOwn =
            rec.ownerId === actor.uid ||
            rec.assignedToUid === actor.uid ||
            (Array.isArray(rec.sharedWithUids) && rec.sharedWithUids.includes(actor.uid));
          return !isOwn && (!rec.id || !incomingIds.has(rec.id));
        });
        return [...preservedHidden, ...(incomingArr || [])];
      };
      snapshotToPersist = {
        ...snapshotToPersist,
        companies: mergeArray(existingSnapshot.companies, incomingSnapshot.companies),
        contacts: mergeArray(existingSnapshot.contacts, incomingSnapshot.contacts),
        deals: mergeArray(existingSnapshot.deals, incomingSnapshot.deals),
        activities: mergeArray(existingSnapshot.activities, incomingSnapshot.activities),
        campaigns: mergeArray(existingSnapshot.campaigns, incomingSnapshot.campaigns),
        quotes: mergeArray(existingSnapshot.quotes, incomingSnapshot.quotes),
      };
    }
  }

  const pipelines =
    snapshotToPersist.workspace?.pipelines ||
    existingSnapshot?.workspace?.pipelines ||
    DEFAULT_PIPELINES;

  const existingDealsList = Array.isArray(existingSnapshot?.deals)
    ? (existingSnapshot!.deals as Deal[])
    : [];
  const existingDealsById = new Map<string, Deal>();
  for (const d of existingDealsList) {
    if (d && d.id) existingDealsById.set(d.id, d);
  }

  const incomingDealsList = Array.isArray(snapshotToPersist.deals)
    ? (snapshotToPersist.deals as Deal[])
    : [];
  const incomingDealsById = new Map<string, Deal>();
  for (const d of incomingDealsList) {
    if (d && d.id) incomingDealsById.set(d.id, d);
  }

  // Block hard deletion / omission of closed deals
  for (const existingDeal of existingDealsList) {
    if (!existingDeal || !existingDeal.id) continue;
    if (!incomingDealsById.has(existingDeal.id)) {
      if (isClosedDealStatus(existingDeal.status)) {
        if (!isCompanyAdmin && existingDeal.ownerId !== actor.uid) {
          throw new DealLockError(
            403,
            'FORBIDDEN',
            'You do not have permission to remove a closed deal owned by another team member.'
          );
        }
        throw new DealLockError(
          409,
          'DEAL_LOCKED',
          `Closed deal "${existingDeal.title || existingDeal.id}" is locked and cannot be deleted.`
        );
      }
      if (!isCompanyAdmin && existingDeal.ownerId !== actor.uid) {
        throw new DealLockError(
          403,
          'FORBIDDEN',
          'You do not have permission to delete a deal owned by another team member.'
        );
      }
    }
  }

  const reconciledDeals: Deal[] = [];
  for (const incomingDeal of incomingDealsList) {
    if (!incomingDeal || !incomingDeal.id) {
      reconciledDeals.push(incomingDeal);
      continue;
    }

    const existingDeal = existingDealsById.get(incomingDeal.id);
    if (!existingDeal) {
      // Brand new deal: never allow non-admin to spoof another owner or fabricate outcome history
      const safeOwnerId = isCompanyAdmin ? incomingDeal.ownerId || actor.uid : actor.uid;
      const safeOwnerName = isCompanyAdmin
        ? incomingDeal.ownerName || actor.name
        : actor.name || incomingDeal.ownerName;
      const cleanNewDeal: Deal = {
        ...incomingDeal,
        ownerId: safeOwnerId,
        ownerName: safeOwnerName,
        outcomeHistory: [],
        reopenedAt: undefined,
        reopenedByUid: undefined,
        reopenedByName: undefined,
        pendingReopenEventId: undefined,
      };
      if (isClosedDealStatus(cleanNewDeal.status)) {
        const pipeline = getPipelineForDeal(cleanNewDeal.pipelineId, pipelines);
        const firstOpen = pipeline?.stages.find((s) => s.kind === 'open');
        const closeEvent: DealOutcomeEvent = {
          id: makeOutcomeEventId('closed', cleanNewDeal.id, nowIso),
          action: 'closed',
          outcome: cleanNewDeal.status,
          stage: cleanNewDeal.stage,
          previousOpenStage: cleanNewDeal.lastOpenStage || firstOpen?.stage || '',
          actorUid: actor.uid,
          actorName: actor.name || safeOwnerName || actor.uid,
          timestamp: nowIso,
          ...(cleanNewDeal.lostReason ? { note: cleanNewDeal.lostReason } : {}),
        };
        cleanNewDeal.lastOpenStage = closeEvent.previousOpenStage;
        cleanNewDeal.closedAt = nowIso;
        cleanNewDeal.closedByUid = actor.uid;
        cleanNewDeal.closedByName = closeEvent.actorName;
        cleanNewDeal.outcomeHistory = [closeEvent];
      } else {
        cleanNewDeal.lastOpenStage = cleanNewDeal.stage;
      }
      reconciledDeals.push(cleanNewDeal);
      continue;
    }

    // Existing deal: enforce append-only history integrity (if incoming provides history)
    const preservedHistory = Array.isArray(incomingDeal.outcomeHistory)
      ? validateHistoryAppendOnly(
          existingDeal.outcomeHistory,
          incomingDeal.outcomeHistory,
          existingDeal.id
        )
      : (existingDeal.outcomeHistory || []).map((ev) => ({ ...ev }));

    const existingClosed = isClosedDealStatus(existingDeal.status);
    const incomingClosed = isClosedDealStatus(incomingDeal.status);

    // Case 1: Existing deal is CLOSED (Won or Lost)
    if (existingClosed) {
      // Check explicit reopen transition: Closed -> Open
      if (!incomingClosed && incomingDeal.status === 'Open') {
        if (!canReopenDeal({ uid: actor.uid, isCompanyAdmin }, existingDeal)) {
          throw new DealLockError(
            403,
            'FORBIDDEN',
            'Only the deal owner or a Company Admin can reopen a closed deal.'
          );
        }
        if (hasNonStageMutationOnReopen(existingDeal, incomingDeal)) {
          throw new DealLockError(
            409,
            'DEAL_LOCKED',
            'Reopen the deal first before editing its value, title, owner, or relationships.'
          );
        }
        const pipeline = getPipelineForDeal(existingDeal.pipelineId, pipelines);
        const openStages = pipeline?.stages.filter((s) => s.kind === 'open') || [];
        const matchedStage = openStages.find((s) => s.stage === incomingDeal.stage);
        if (!matchedStage) {
          throw new DealLockError(
            400,
            'INVALID_REOPEN_STAGE',
            `Cannot reopen deal to "${incomingDeal.stage}". Target stage must be an open stage in the deal's pipeline.`
          );
        }

        const clientEventId =
          typeof incomingDeal.pendingReopenEventId === 'string' &&
          incomingDeal.pendingReopenEventId.trim()
            ? incomingDeal.pendingReopenEventId.trim().slice(0, 128)
            : undefined;
        const alreadyRecorded =
          clientEventId &&
          preservedHistory.some((ev) => ev.clientEventId && ev.clientEventId === clientEventId);

        const nextHistory = [...preservedHistory];
        if (!alreadyRecorded) {
          nextHistory.push({
            id: makeOutcomeEventId('reopened', existingDeal.id, nowIso),
            action: 'reopened',
            outcome: 'Open',
            stage: matchedStage.stage,
            previousOpenStage: existingDeal.lastOpenStage || matchedStage.stage,
            actorUid: actor.uid,
            actorName: actor.name || actor.uid,
            timestamp: nowIso,
            ...(clientEventId ? { clientEventId } : {}),
          });
        }

        reconciledDeals.push({
          ...existingDeal,
          stage: matchedStage.stage,
          probability: matchedStage.defaultProbability,
          status: 'Open',
          lostReason: '',
          lastOpenStage: matchedStage.stage,
          closedAt: existingDeal.closedAt,
          closedByUid: existingDeal.closedByUid,
          closedByName: existingDeal.closedByName,
          reopenedAt: nowIso,
          reopenedByUid: actor.uid,
          reopenedByName: actor.name || actor.uid,
          outcomeHistory: nextHistory,
          pendingReopenEventId: undefined,
          updatedAt: incomingDeal.updatedAt || (new Date(nowIso) as unknown as Date),
        });
        continue;
      }

      // Deal remains closed: block any business/ownership/delete mutation
      if (hasDealBusinessMutation(existingDeal, incomingDeal)) {
        if (
          !isCompanyAdmin &&
          (existingDeal.ownerId !== actor.uid || incomingDeal.ownerId !== existingDeal.ownerId)
        ) {
          throw new DealLockError(
            403,
            'FORBIDDEN',
            'You do not have permission to modify a closed deal.'
          );
        }
        throw new DealLockError(
          409,
          'DEAL_LOCKED',
          `Closed deal "${existingDeal.title || existingDeal.id}" is locked. Reopen it before editing, moving, or deleting.`
        );
      }

      // Unchanged closed deal carried forward in snapshot: preserve trusted server fields
      reconciledDeals.push({
        ...existingDeal,
        outcomeHistory: preservedHistory,
        pendingReopenEventId: undefined,
      });
      continue;
    }

    // Case 2: Existing deal is OPEN
    if (!isCompanyAdmin && incomingDeal.ownerId && incomingDeal.ownerId !== existingDeal.ownerId) {
      throw new DealLockError(
        403,
        'FORBIDDEN',
        'Only a Company Admin can change deal ownership.'
      );
    }

    const effectiveOwnerId = isCompanyAdmin
      ? incomingDeal.ownerId || existingDeal.ownerId
      : existingDeal.ownerId;
    const effectiveOwnerName = isCompanyAdmin
      ? incomingDeal.ownerName || existingDeal.ownerName
      : existingDeal.ownerName;

    if (incomingClosed) {
      const closeEvent: DealOutcomeEvent = {
        id: makeOutcomeEventId('closed', existingDeal.id, nowIso),
        action: 'closed',
        outcome: incomingDeal.status,
        stage: incomingDeal.stage,
        previousOpenStage: existingDeal.stage || existingDeal.lastOpenStage || '',
        actorUid: actor.uid,
        actorName: actor.name || actor.uid,
        timestamp: nowIso,
        ...(incomingDeal.lostReason ? { note: incomingDeal.lostReason } : {}),
      };
      reconciledDeals.push({
        ...incomingDeal,
        ownerId: effectiveOwnerId,
        ownerName: effectiveOwnerName,
        lastOpenStage: closeEvent.previousOpenStage,
        closedAt: nowIso,
        closedByUid: actor.uid,
        closedByName: actor.name || actor.uid,
        reopenedAt: existingDeal.reopenedAt,
        reopenedByUid: existingDeal.reopenedByUid,
        reopenedByName: existingDeal.reopenedByName,
        outcomeHistory: [...preservedHistory, closeEvent],
        pendingReopenEventId: undefined,
      });
      continue;
    }

    // Remains open: track latest open stage and preserve all historical close/reopen metadata
    const pipeline = getPipelineForDeal(incomingDeal.pipelineId, pipelines);
    const stageMeta = pipeline?.stages.find((s) => s.stage === incomingDeal.stage);
    const nextLastOpenStage =
      stageMeta?.kind === 'open'
        ? incomingDeal.stage
        : existingDeal.lastOpenStage || existingDeal.stage;

    reconciledDeals.push({
      ...incomingDeal,
      ownerId: effectiveOwnerId,
      ownerName: effectiveOwnerName,
      lastOpenStage: nextLastOpenStage,
      closedAt: existingDeal.closedAt,
      closedByUid: existingDeal.closedByUid,
      closedByName: existingDeal.closedByName,
      reopenedAt: existingDeal.reopenedAt,
      reopenedByUid: existingDeal.reopenedByUid,
      reopenedByName: existingDeal.reopenedByName,
      outcomeHistory: preservedHistory,
      pendingReopenEventId: undefined,
    });
  }

  // Deduplicate activities by clientRequestId to keep meeting/task creation retries idempotent
  const existingActivities = Array.isArray(existingSnapshot?.activities)
    ? (existingSnapshot!.activities as Activity[])
    : [];
  const existingByReqId = new Map<string, Activity>();
  const existingActivitiesById = new Map<string, Activity>();
  for (const act of existingActivities) {
    if (act && act.id) {
      existingActivitiesById.set(act.id, act);
    }
    if (act && act.clientRequestId) {
      existingByReqId.set(act.clientRequestId, act);
    }
  }
  const seenReqIds = new Set<string>();
  const reconciledActivities: Activity[] = [];
  for (const act of (snapshotToPersist.activities || []) as Activity[]) {
    if (act && act.clientRequestId) {
      const key = act.clientRequestId.trim();
      if (seenReqIds.has(key)) continue;
      seenReqIds.add(key);
      const prior = existingByReqId.get(key);
      if (prior && prior.id !== act.id) {
        reconciledActivities.push(prior);
        continue;
      }
    }
    const existingAct = act?.id ? existingActivitiesById.get(act.id) : undefined;
    const safeOwnerId =
      !existingAct && !isCompanyAdmin ? actor.uid : act?.ownerId || existingAct?.ownerId || actor.uid;
    const safeOwnerName =
      !existingAct && !isCompanyAdmin
        ? actor.name || act?.ownerName || actor.uid
        : act?.ownerName || existingAct?.ownerName || actor.name;
    // Validate optional meetingLink URL scheme
    if (act && act.meetingLink) {
      const check = sanitizeMeetingUrl(act.meetingLink);
      if (!check.valid) {
        throw new DealLockError(
          400,
          'INVALID_MEETING_URL',
          check.reason || 'Invalid meeting link URL.'
        );
      }
      reconciledActivities.push({
        ...act,
        ownerId: safeOwnerId,
        ownerName: safeOwnerName,
        meetingLink: check.normalizedUrl,
      });
      continue;
    }
    reconciledActivities.push(
      act
        ? {
            ...act,
            ownerId: safeOwnerId,
            ownerName: safeOwnerName,
          }
        : act
    );
  }

  return {
    ...snapshotToPersist,
    deals: reconciledDeals,
    activities: reconciledActivities,
  };
}
