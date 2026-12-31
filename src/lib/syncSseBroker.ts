import type { Request, Response } from 'express';
import type { SyncConflictItem, SyncOperationRecord, WorkspaceSyncStateRow } from './postgresSyncHub.ts';

export type SyncSseEventName =
  | 'sync.ready'
  | 'sync.operation'
  | 'sync.conflict'
  | 'sync.conflict_resolved'
  | 'sync.archival_status'
  | 'sync.session_invalidated'
  | 'sync.ping';

export interface SyncSseCallerContext {
  workspaceId: string;
  uid: string;
  role: string;
  isMaster: boolean;
  staffVisibilityMode?: 'all' | 'assigned';
  visibleRecordIdsByKind?: Record<string, Set<string>>;
}

interface ConnectedSseClient {
  id: string;
  workspaceId: string;
  caller: SyncSseCallerContext;
  res: Response;
  lastDeliveredSeq: number;
  heartbeatTimer: ReturnType<typeof setInterval>;
}

export const PRIVATE_NOTE_FIELDS = ['privateWorkspaceNotes', 'internalOwnerOnlyNotes'] as const;
export const STAFF_ASSIGNED_RESTRICTED_MODULES = new Set([
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
]);
export const STAFF_PRIVILEGED_ADMIN_ONLY_MODULES = new Set([
  'auditLogs',
  'customRoles',
  'teamSettings',
  'outboundWebhooks',
]);
const HISTORY_ALLOWED_ENTITY_KINDS = new Set([
  'company',
  'contact',
  'deal',
  'activity',
  'quote',
]);
const MODULE_TO_ENTITY_KIND: Record<string, string> = {
  companies: 'company',
  contacts: 'contact',
  deals: 'deal',
  activities: 'activity',
  quotes: 'quote',
};

function createEmptyVisibleRecordIdsByKind(): Record<string, Set<string>> {
  return {
    company: new Set(),
    contact: new Set(),
    deal: new Set(),
    activity: new Set(),
    quote: new Set(),
  };
}

export function isCallerAdmin(caller: { role: string; isMaster?: boolean }): boolean {
  return Boolean(
    caller.isMaster ||
      caller.role === 'master_admin' ||
      caller.role === 'company_admin'
  );
}

export function stripPrivateNoteFields(
  obj: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!obj || typeof obj !== 'object') return {};
  const copy = { ...obj };
  for (const field of PRIVATE_NOTE_FIELDS) {
    if (field in copy) {
      delete copy[field];
    }
  }
  return copy;
}

export function getNotificationRecipientUid(data: Record<string, unknown>): string {
  if (typeof data.recipientUid === 'string' && data.recipientUid.trim()) {
    return data.recipientUid.trim();
  }
  if (typeof data.ownerUid === 'string' && data.ownerUid.trim()) {
    return data.ownerUid.trim();
  }
  return '';
}

export function isRecordDataAccessibleToCaller(
  moduleName: string,
  data: Record<string, unknown>,
  caller: {
    uid: string;
    role: string;
    isMaster?: boolean;
    staffVisibilityMode?: 'all' | 'assigned';
    visibleRecordIdsByKind?: Record<string, Set<string>>;
  },
  fallbackOwnerUid?: string | null
): boolean {
  if (isCallerAdmin(caller)) return true;

  if (STAFF_PRIVILEGED_ADMIN_ONLY_MODULES.has(moduleName)) {
    return false;
  }

  if (moduleName === 'teamNotifications') {
    const recipient = getNotificationRecipientUid(data);
    return !recipient || recipient === caller.uid;
  }

  if (moduleName === 'teamShares') {
    const senderUid = typeof data.senderUid === 'string' ? data.senderUid.trim() : '';
    const recipientUid = typeof data.recipientUid === 'string' ? data.recipientUid.trim() : '';
    const ownerUid = typeof fallbackOwnerUid === 'string' ? fallbackOwnerUid.trim() : '';
    return senderUid === caller.uid || recipientUid === caller.uid || ownerUid === caller.uid;
  }

  if (moduleName === 'teamTransfers') {
    const prevUid = typeof data.previousOwnerUid === 'string' ? data.previousOwnerUid.trim() : '';
    const newUid = typeof data.newOwnerUid === 'string' ? data.newOwnerUid.trim() : '';
    const reqUid = typeof data.requestedByUid === 'string' ? data.requestedByUid.trim() : '';
    const ownerUid = typeof fallbackOwnerUid === 'string' ? fallbackOwnerUid.trim() : '';
    return (
      prevUid === caller.uid ||
      newUid === caller.uid ||
      reqUid === caller.uid ||
      ownerUid === caller.uid
    );
  }

  if (moduleName === 'teamAssignments') {
    const assignedToUid = typeof data.assignedToUid === 'string' ? data.assignedToUid.trim() : '';
    const assignedByUid = typeof data.assignedByUid === 'string' ? data.assignedByUid.trim() : '';
    const ownerUid = typeof fallbackOwnerUid === 'string' ? fallbackOwnerUid.trim() : '';
    return assignedToUid === caller.uid || assignedByUid === caller.uid || ownerUid === caller.uid;
  }

  if (moduleName === 'teamAttestations') {
    const uid = typeof data.uid === 'string' ? data.uid.trim() : '';
    const ownerUid = typeof fallbackOwnerUid === 'string' ? fallbackOwnerUid.trim() : '';
    return uid === caller.uid || ownerUid === caller.uid;
  }

  if (moduleName === 'fileLinks') {
    const uploadedByUid = typeof data.uploadedByUid === 'string' ? data.uploadedByUid.trim() : '';
    const ownerId = typeof data.ownerId === 'string' ? data.ownerId.trim() : '';
    const ownerUid = typeof fallbackOwnerUid === 'string' ? fallbackOwnerUid.trim() : '';
    return (
      uploadedByUid === caller.uid ||
      ownerId === caller.uid ||
      ownerUid === caller.uid
    );
  }

  if (moduleName === 'crmHistory') {
    const entityKind = typeof data.entityKind === 'string' ? data.entityKind : '';
    const entityId = typeof data.entityId === 'string' ? data.entityId : '';
    if (!HISTORY_ALLOWED_ENTITY_KINDS.has(entityKind) || !entityId) {
      return false;
    }
    if (caller.staffVisibilityMode === 'assigned') {
      const allowedSet = caller.visibleRecordIdsByKind?.[entityKind];
      if (!allowedSet || !allowedSet.has(entityId)) {
        return false;
      }
    }
    return true;
  }

  if (
    caller.staffVisibilityMode === 'assigned' &&
    STAFF_ASSIGNED_RESTRICTED_MODULES.has(moduleName)
  ) {
    const ownerId =
      typeof data.ownerId === 'string' && data.ownerId.trim()
        ? data.ownerId.trim()
        : typeof fallbackOwnerUid === 'string' && fallbackOwnerUid.trim()
          ? fallbackOwnerUid.trim()
          : '';
    const assignedToUid =
      typeof data.assignedToUid === 'string' ? data.assignedToUid.trim() : '';
    const sharedWithUids = Array.isArray(data.sharedWithUids)
      ? data.sharedWithUids.map(String)
      : [];
    return (
      ownerId === caller.uid ||
      assignedToUid === caller.uid ||
      sharedWithUids.includes(caller.uid)
    );
  }

  return true;
}

export function sanitizeConflictForCaller(
  conflict: SyncConflictItem,
  caller: {
    uid: string;
    role: string;
    isMaster?: boolean;
    staffVisibilityMode?: 'all' | 'assigned';
    visibleRecordIdsByKind?: Record<string, Set<string>>;
  },
  existingRecord?: { ownerUid?: string | null; data?: Record<string, unknown> } | null
): SyncConflictItem | null {
  if (isCallerAdmin(caller)) {
    return conflict;
  }

  if (STAFF_PRIVILEGED_ADMIN_ONLY_MODULES.has(conflict.module)) {
    return null;
  }

  const remoteData =
    conflict.remoteData && typeof conflict.remoteData === 'object' ? conflict.remoteData : {};
  const localData =
    conflict.localData && typeof conflict.localData === 'object' ? conflict.localData : {};
  const baseData =
    conflict.baseData && typeof conflict.baseData === 'object' ? conflict.baseData : {};

  // Fail closed if existing record, remoteData, baseData, or localData is inaccessible
  const hasExistingData = Boolean(
    existingRecord?.data && Object.keys(existingRecord.data).length > 0
  );
  const hasRemoteData = Object.keys(remoteData).length > 0;
  const hasBaseData = Object.keys(baseData).length > 0;
  const hasLocalData = Object.keys(localData).length > 0;

  const existingRecordOwner =
    typeof existingRecord?.data?.ownerId === 'string' && existingRecord.data.ownerId.trim()
      ? existingRecord.data.ownerId.trim()
      : typeof existingRecord?.ownerUid === 'string' && existingRecord.ownerUid.trim()
        ? existingRecord.ownerUid.trim()
        : null;

  if (hasExistingData) {
    if (
      !isRecordDataAccessibleToCaller(
        conflict.module,
        existingRecord!.data!,
        caller,
        existingRecord?.ownerUid ?? null
      )
    ) {
      return null;
    }
  }
  if (hasRemoteData) {
    if (
      !isRecordDataAccessibleToCaller(
        conflict.module,
        remoteData,
        caller,
        existingRecordOwner || conflict.remoteActorUid || null
      )
    ) {
      return null;
    }
  }
  if (hasBaseData) {
    if (
      !isRecordDataAccessibleToCaller(
        conflict.module,
        baseData,
        caller,
        existingRecordOwner
      )
    ) {
      return null;
    }
  }
  if (hasLocalData) {
    if (
      !isRecordDataAccessibleToCaller(
        conflict.module,
        localData,
        caller,
        existingRecordOwner || conflict.localActorUid || null
      )
    ) {
      return null;
    }
  }
  // If conflict has no snapshots at all on a restricted/history/notification module, fail closed
  if (
    !hasExistingData &&
    !hasRemoteData &&
    !hasBaseData &&
    !hasLocalData &&
    (STAFF_ASSIGNED_RESTRICTED_MODULES.has(conflict.module) ||
      conflict.module === 'crmHistory' ||
      conflict.module === 'teamNotifications')
  ) {
    return null;
  }

  const sanitizedResolutionData = conflict.resolutionData
    ? (() => {
        const cleaned = stripPrivateNoteFields(conflict.resolutionData);
        if (cleaned.data && typeof cleaned.data === 'object' && !Array.isArray(cleaned.data)) {
          cleaned.data = stripPrivateNoteFields(cleaned.data as Record<string, unknown>);
        }
        return cleaned;
      })()
    : null;

  return {
    ...conflict,
    baseData: stripPrivateNoteFields(baseData),
    localData: stripPrivateNoteFields(localData),
    remoteData: stripPrivateNoteFields(remoteData),
    resolutionData: sanitizedResolutionData,
    conflictingFields: Array.isArray(conflict.conflictingFields)
      ? conflict.conflictingFields.filter(
          (f) => !(PRIVATE_NOTE_FIELDS as readonly string[]).includes(f)
        )
      : conflict.conflictingFields,
  };
}

export function sanitizeOperationPayloadForCaller(
  op: SyncOperationRecord,
  caller: SyncSseCallerContext
): SyncOperationRecord | null {
  if (isCallerAdmin(caller)) {
    return op;
  }

  // Privileged admin-only modules are never exposed to Staff
  if (STAFF_PRIVILEGED_ADMIN_ONLY_MODULES.has(op.module)) {
    return null;
  }

  const rawPayload = op.payload && typeof op.payload === 'object' ? op.payload : {};
  if (!isRecordDataAccessibleToCaller(op.module, rawPayload, caller, op.actorUid || null)) {
    return null;
  }

  return {
    ...op,
    payload: stripPrivateNoteFields(rawPayload),
  };
}

function formatSseFrame(params: {
  id?: string | number;
  event: SyncSseEventName;
  data: unknown;
}): string {
  const lines: string[] = [];
  if (params.id !== undefined && params.id !== null) {
    lines.push(`id: ${params.id}`);
  }
  lines.push(`event: ${params.event}`);
  lines.push(`data: ${JSON.stringify(params.data)}`);
  return `${lines.join('\n')}\n\n`;
}

export function createSyncSseBroker(options: { heartbeatIntervalMs?: number } = {}) {
  const heartbeatIntervalMs = Math.max(5_000, options.heartbeatIntervalMs ?? 25_000);
  const clientsByWorkspace = new Map<string, Set<ConnectedSseClient>>();
  let closed = false;
  let seqIdCounter = 0;

  const removeClient = (client: ConnectedSseClient) => {
    clearInterval(client.heartbeatTimer);
    const set = clientsByWorkspace.get(client.workspaceId);
    if (set) {
      set.delete(client);
      if (set.size === 0) {
        clientsByWorkspace.delete(client.workspaceId);
      }
    }
  };

  const updateClientVisibilityForOp = (
    client: ConnectedSseClient,
    op: SyncOperationRecord,
    staffVisibilityMode?: 'all' | 'assigned'
  ): SyncSseCallerContext => {
    const prevMode = client.caller.staffVisibilityMode;
    const payloadVisMode =
      op.module === 'workspace' &&
      (op.payload?.staffVisibilityMode === 'assigned' || op.payload?.staffVisibilityMode === 'all')
        ? (op.payload.staffVisibilityMode as 'all' | 'assigned')
        : undefined;
    const nextMode = payloadVisMode ?? staffVisibilityMode ?? prevMode;
    if (nextMode) {
      client.caller.staffVisibilityMode = nextMode;
    }

    const isAdmin = isCallerAdmin(client.caller);
    if (isAdmin) {
      return client.caller;
    }

    // Fail closed if workspace visibility transitioned from 'all' to 'assigned' and hasn't been rebuilt yet
    if (prevMode !== 'assigned' && nextMode === 'assigned') {
      client.caller.visibleRecordIdsByKind = createEmptyVisibleRecordIdsByKind();
    }

    const kind = MODULE_TO_ENTITY_KIND[op.module];
    if (kind) {
      if (!client.caller.visibleRecordIdsByKind) {
        client.caller.visibleRecordIdsByKind = createEmptyVisibleRecordIdsByKind();
      }
      if (!client.caller.visibleRecordIdsByKind[kind]) {
        client.caller.visibleRecordIdsByKind[kind] = new Set();
      }
      const rawPayload = op.payload && typeof op.payload === 'object' ? op.payload : {};
      const isHardDeleted = op.opType === 'delete' || rawPayload.isDeleted === true;
      if (isHardDeleted) {
        client.caller.visibleRecordIdsByKind[kind]!.delete(op.recordId);
      } else if (
        isRecordDataAccessibleToCaller(
          op.module,
          rawPayload,
          client.caller,
          op.actorUid || null
        )
      ) {
        client.caller.visibleRecordIdsByKind[kind]!.add(op.recordId);
      } else {
        client.caller.visibleRecordIdsByKind[kind]!.delete(op.recordId);
      }
    }

    return client.caller;
  };

  const safeWrite = (client: ConnectedSseClient, chunk: string): boolean => {
    if (closed || client.res.writableEnded || client.res.destroyed) {
      removeClient(client);
      return false;
    }
    try {
      client.res.write(chunk);
      return true;
    } catch {
      removeClient(client);
      return false;
    }
  };

  return {
    attachStream(params: {
      req: Request;
      res: Response;
      caller: SyncSseCallerContext;
      replayOperations: SyncOperationRecord[];
      state: WorkspaceSyncStateRow;
      openConflictCount: number;
    }): () => void {
      if (closed) {
        params.res.status(503).json({ error: 'SSE broker is shutting down.' });
        return () => undefined;
      }

      params.res.status(200);
      params.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      params.res.setHeader('Cache-Control', 'no-cache, no-transform');
      params.res.setHeader('Connection', 'keep-alive');
      params.res.setHeader('X-Accel-Buffering', 'no');
      params.res.flushHeaders?.();

      seqIdCounter += 1;
      const client: ConnectedSseClient = {
        id: `sse_${Date.now()}_${seqIdCounter}`,
        workspaceId: params.caller.workspaceId,
        caller: params.caller,
        res: params.res,
        lastDeliveredSeq: 0,
        heartbeatTimer: setInterval(() => {
          safeWrite(
            client,
            formatSseFrame({
              event: 'sync.ping',
              data: { ts: new Date().toISOString() },
            })
          );
        }, heartbeatIntervalMs),
      };
      client.heartbeatTimer.unref?.();

      let set = clientsByWorkspace.get(params.caller.workspaceId);
      if (!set) {
        set = new Set();
        clientsByWorkspace.set(params.caller.workspaceId, set);
      }
      set.add(client);

      safeWrite(
        client,
        formatSseFrame({
          event: 'sync.ready',
          data: {
            workspaceId: params.caller.workspaceId,
            lastAcceptedSeqNo: params.state.lastAcceptedSeqNo,
            lastVerifiedSeqWatermark: params.state.lastVerifiedSeqWatermark,
            archivalStatus: params.state.archivalStatus,
            openConflictCount: params.openConflictCount,
          },
        })
      );

      for (const op of params.replayOperations) {
        if (op.seqNo <= client.lastDeliveredSeq) continue;
        const visible = sanitizeOperationPayloadForCaller(op, client.caller);
        client.lastDeliveredSeq = op.seqNo;
        if (!visible) continue;
        safeWrite(
          client,
          formatSseFrame({
            id: op.seqNo,
            event: 'sync.operation',
            data: visible,
          })
        );
      }

      const onClose = () => removeClient(client);
      params.req.on('close', onClose);
      params.req.on('aborted', onClose);
      return onClose;
    },

    refreshWorkspaceClientVisibility(
      workspaceId: string,
      staffVisibilityMode: 'all' | 'assigned',
      resolveVisibleIds: (caller: SyncSseCallerContext) => Record<string, Set<string>>
    ): void {
      const set = clientsByWorkspace.get(workspaceId);
      if (!set || set.size === 0) return;
      for (const client of Array.from(set)) {
        client.caller.staffVisibilityMode = staffVisibilityMode;
        if (!isCallerAdmin(client.caller)) {
          client.caller.visibleRecordIdsByKind = resolveVisibleIds(client.caller);
        }
      }
    },

    publishOperation(
      op: SyncOperationRecord,
      staffVisibilityMode?: 'all' | 'assigned'
    ): number {
      const set = clientsByWorkspace.get(op.workspaceId);
      if (!set || set.size === 0) return 0;
      let delivered = 0;
      for (const client of Array.from(set)) {
        if (op.seqNo <= client.lastDeliveredSeq) {
          continue;
        }
        client.lastDeliveredSeq = op.seqNo;
        const callerCtx = updateClientVisibilityForOp(client, op, staffVisibilityMode);
        const visible = sanitizeOperationPayloadForCaller(op, callerCtx);
        if (!visible) continue;
        if (
          safeWrite(
            client,
            formatSseFrame({
              id: op.seqNo,
              event: 'sync.operation',
              data: visible,
            })
          )
        ) {
          delivered += 1;
        }
      }
      return delivered;
    },

    publishConflict(
      conflict: SyncConflictItem,
      staffVisibilityMode?: 'all' | 'assigned',
      existingRecord?: { ownerUid?: string | null; data?: Record<string, unknown> } | null
    ): void {
      const set = clientsByWorkspace.get(conflict.workspaceId);
      if (!set) return;
      for (const client of Array.from(set)) {
        const callerCtx: SyncSseCallerContext = staffVisibilityMode
          ? { ...client.caller, staffVisibilityMode }
          : client.caller;
        const visibleConflict = sanitizeConflictForCaller(
          conflict,
          callerCtx,
          existingRecord ?? null
        );
        if (!visibleConflict) {
          continue;
        }
        const isAdmin = isCallerAdmin(callerCtx);
        if (
          !isAdmin &&
          callerCtx.staffVisibilityMode === 'assigned' &&
          client.caller.uid !== conflict.localActorUid &&
          client.caller.uid !== conflict.remoteActorUid &&
          !STAFF_ASSIGNED_RESTRICTED_MODULES.has(conflict.module)
        ) {
          continue;
        }
        safeWrite(
          client,
          formatSseFrame({
            event: 'sync.conflict',
            data: visibleConflict,
          })
        );
      }
    },

    publishConflictResolved(
      conflict: SyncConflictItem,
      op: SyncOperationRecord,
      staffVisibilityMode?: 'all' | 'assigned',
      existingRecord?: { ownerUid?: string | null; data?: Record<string, unknown> } | null
    ): void {
      const set = clientsByWorkspace.get(conflict.workspaceId);
      if (!set) return;
      for (const client of Array.from(set)) {
        const callerCtx: SyncSseCallerContext = staffVisibilityMode
          ? { ...client.caller, staffVisibilityMode }
          : client.caller;
        const visibleConflict = sanitizeConflictForCaller(
          conflict,
          callerCtx,
          existingRecord ?? null
        );
        const visibleOp = sanitizeOperationPayloadForCaller(op, callerCtx);
        if (!visibleConflict || !visibleOp) {
          continue;
        }
        safeWrite(
          client,
          formatSseFrame({
            event: 'sync.conflict_resolved',
            data: { conflict: visibleConflict, seqNo: visibleOp.seqNo },
          })
        );
      }
    },

    publishArchivalStatus(state: WorkspaceSyncStateRow): void {
      const set = clientsByWorkspace.get(state.workspaceId);
      if (!set) return;
      for (const client of Array.from(set)) {
        safeWrite(
          client,
          formatSseFrame({
            event: 'sync.archival_status',
            data: state,
          })
        );
      }
    },

    disconnectUser(
      workspaceId: string,
      userUid: string,
      reason: 'access_revoked' | 'permissions_changed' = 'access_revoked'
    ): number {
      const set = clientsByWorkspace.get(workspaceId);
      if (!set || set.size === 0) return 0;
      let disconnected = 0;
      for (const client of Array.from(set)) {
        if (client.caller.uid !== userUid) continue;
        removeClient(client);
        if (!client.res.writableEnded && !client.res.destroyed) {
          try {
            client.res.write(
              formatSseFrame({
                event: 'sync.session_invalidated',
                data: { workspaceId, reason },
              })
            );
          } catch {
            // ignore
          }
          try {
            client.res.end();
          } catch {
            // ignore
          }
        }
        disconnected += 1;
      }
      return disconnected;
    },

    disconnectWorkspaceNonAdmins(
      workspaceId: string,
      reason: 'permissions_changed' | 'access_revoked' = 'permissions_changed'
    ): number {
      const set = clientsByWorkspace.get(workspaceId);
      if (!set || set.size === 0) return 0;
      let disconnected = 0;
      for (const client of Array.from(set)) {
        if (isCallerAdmin(client.caller)) continue;
        removeClient(client);
        if (!client.res.writableEnded && !client.res.destroyed) {
          try {
            client.res.write(
              formatSseFrame({
                event: 'sync.session_invalidated',
                data: { workspaceId, reason },
              })
            );
          } catch {
            // ignore
          }
          try {
            client.res.end();
          } catch {
            // ignore
          }
        }
        disconnected += 1;
      }
      return disconnected;
    },

    disconnectWorkspaceAll(
      workspaceId: string,
      reason: 'workspace_removed' | 'access_revoked' = 'workspace_removed'
    ): number {
      const set = clientsByWorkspace.get(workspaceId);
      if (!set || set.size === 0) return 0;
      let disconnected = 0;
      for (const client of Array.from(set)) {
        removeClient(client);
        if (!client.res.writableEnded && !client.res.destroyed) {
          try {
            client.res.write(
              formatSseFrame({
                event: 'sync.session_invalidated',
                data: { workspaceId, reason },
              })
            );
          } catch {
            // ignore
          }
          try {
            client.res.end();
          } catch {
            // ignore
          }
        }
        disconnected += 1;
      }
      return disconnected;
    },

    disconnectUserEverywhere(
      userUid: string,
      reason: 'access_revoked' | 'permissions_changed' = 'access_revoked'
    ): number {
      let total = 0;
      for (const workspaceId of Array.from(clientsByWorkspace.keys())) {
        total += this.disconnectUser(workspaceId, userUid, reason);
      }
      return total;
    },

    getConnectedCount(workspaceId?: string): number {
      if (workspaceId) {
        return clientsByWorkspace.get(workspaceId)?.size ?? 0;
      }
      let total = 0;
      for (const set of clientsByWorkspace.values()) {
        total += set.size;
      }
      return total;
    },

    async close(): Promise<void> {
      closed = true;
      for (const set of clientsByWorkspace.values()) {
        for (const client of Array.from(set)) {
          clearInterval(client.heartbeatTimer);
          try {
            client.res.end();
          } catch {
            // ignore
          }
        }
        set.clear();
      }
      clientsByWorkspace.clear();
    },
  };
}

export type SyncSseBroker = ReturnType<typeof createSyncSseBroker>;
