import type { Request, Response } from 'express';
import type { SyncConflictItem, SyncOperationRecord, WorkspaceSyncStateRow } from './postgresSyncHub.ts';

export type SyncSseEventName =
  | 'sync.ready'
  | 'sync.operation'
  | 'sync.conflict'
  | 'sync.conflict_resolved'
  | 'sync.archival_status'
  | 'sync.ping';

export interface SyncSseCallerContext {
  workspaceId: string;
  uid: string;
  role: string;
  isMaster: boolean;
  staffVisibilityMode?: 'all' | 'assigned';
}

interface ConnectedSseClient {
  id: string;
  workspaceId: string;
  caller: SyncSseCallerContext;
  res: Response;
  lastDeliveredSeq: number;
  heartbeatTimer: ReturnType<typeof setInterval>;
}

const PRIVATE_NOTE_FIELDS = ['privateWorkspaceNotes', 'internalOwnerOnlyNotes'] as const;

export function sanitizeOperationPayloadForCaller(
  op: SyncOperationRecord,
  caller: SyncSseCallerContext
): SyncOperationRecord | null {
  if (
    caller.isMaster ||
    caller.role === 'master_admin' ||
    caller.role === 'company_admin'
  ) {
    return op;
  }

  // Filter private notes for staff callers
  const payload = { ...op.payload };
  for (const field of PRIVATE_NOTE_FIELDS) {
    if (field in payload) {
      delete payload[field];
    }
  }

  // Enforce assigned-only staff visibility for entity modules
  if (
    caller.staffVisibilityMode === 'assigned' &&
    ['companies', 'contacts', 'deals', 'activities', 'quotes'].includes(op.module)
  ) {
    const ownerId = typeof payload.ownerId === 'string' ? payload.ownerId : '';
    const assignedToUid = typeof payload.assignedToUid === 'string' ? payload.assignedToUid : '';
    const sharedWithUids = Array.isArray(payload.sharedWithUids)
      ? payload.sharedWithUids.map(String)
      : [];
    const canSee =
      ownerId === caller.uid ||
      assignedToUid === caller.uid ||
      sharedWithUids.includes(caller.uid);
    if (!canSee) {
      return null;
    }
  }

  return {
    ...op,
    payload,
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
        const callerCtx: SyncSseCallerContext = staffVisibilityMode
          ? { ...client.caller, staffVisibilityMode }
          : client.caller;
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

    publishConflict(conflict: SyncConflictItem): void {
      const set = clientsByWorkspace.get(conflict.workspaceId);
      if (!set) return;
      for (const client of Array.from(set)) {
        const isAdmin =
          client.caller.isMaster ||
          client.caller.role === 'master_admin' ||
          client.caller.role === 'company_admin';
        if (
          !isAdmin &&
          client.caller.uid !== conflict.localActorUid &&
          client.caller.uid !== conflict.remoteActorUid
        ) {
          continue;
        }
        safeWrite(
          client,
          formatSseFrame({
            event: 'sync.conflict',
            data: conflict,
          })
        );
      }
    },

    publishConflictResolved(conflict: SyncConflictItem, op: SyncOperationRecord): void {
      const set = clientsByWorkspace.get(conflict.workspaceId);
      if (!set) return;
      for (const client of Array.from(set)) {
        safeWrite(
          client,
          formatSseFrame({
            event: 'sync.conflict_resolved',
            data: { conflict, seqNo: op.seqNo },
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
