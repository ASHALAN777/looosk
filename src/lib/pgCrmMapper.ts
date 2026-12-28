import type { SyncQueueOperation, WorkspaceBackupSnapshot } from '../types/crm';

export const SYNC_ARRAY_MODULES = [
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'bookingLinks',
  'teamMembers',
  'auditLogs',
  'teamNotifications',
  'teamActivity',
  'crmHistory',
  'automations',
  'outboundWebhooks',
] as const;

export type SyncArrayModule = (typeof SYNC_ARRAY_MODULES)[number];

export type SupportedSyncModule =
  | SyncArrayModule
  | 'workspace'
  | 'teamSettings'
  | 'automations'
  | 'outboundWebhooks'
  | 'customRoles';

export function recordRevisionKey(module: string, recordId: string): string {
  return `${module}::${recordId}`;
}

export function mapEntityTypeToSyncModule(
  entityType: SyncQueueOperation['entityType'] | string
): SupportedSyncModule | null {
  switch (entityType) {
    case 'company':
    case 'companies':
      return 'companies';
    case 'contact':
    case 'contacts':
      return 'contacts';
    case 'deal':
    case 'deals':
      return 'deals';
    case 'activity':
    case 'activities':
      return 'activities';
    case 'campaign':
    case 'campaigns':
      return 'campaigns';
    case 'quote':
    case 'quotes':
      return 'quotes';
    case 'automation':
    case 'automations':
      return 'automations';
    case 'bookingLink':
    case 'bookingLinks':
      return 'bookingLinks';
    case 'teamMember':
    case 'teamMembers':
      return 'teamMembers';
    case 'auditLog':
    case 'auditLogs':
      return 'auditLogs';
    case 'outboundWebhooks':
      return 'outboundWebhooks';
    case 'teamActivity':
      return 'teamActivity';
    case 'teamNotifications':
      return 'teamNotifications';
    case 'crmHistory':
      return 'crmHistory';
    case 'teamSettings':
      return 'teamSettings';
    case 'customRoles':
      return 'customRoles';
    case 'workspace':
      return 'workspace';
    case 'trash':
    case 'snapshot':
    default:
      return null;
  }
}

export function normalizeSyncOpType(
  operation: SyncQueueOperation['operation'] | string
): 'create' | 'update' | 'delete' | 'restore' | 'settings_update' | null {
  switch (operation) {
    case 'create':
      return 'create';
    case 'update':
      return 'update';
    case 'delete':
    case 'purge':
      return 'delete';
    case 'restore':
      return 'restore';
    case 'settings_update':
      return 'settings_update';
    case 'sync':
    default:
      return null;
  }
}

export function createEmptyWorkspaceSnapshot(
  workspaceId: string,
  nowIso = new Date().toISOString()
): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: nowIso,
    workspace: {
      id: workspaceId,
      name: '',
      industry: '',
      currency: 'USD',
      monthlyGoal: 0,
      interfaceMode: 'simple',
      customStages: [],
      pipelines: [],
      customFields: [],
      serviceCatalog: [],
      dashboardLayout: [],
    },
    companies: [],
    contacts: [],
    deals: [],
    activities: [],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
    auditLogs: [],
    crmHistory: [],
    teamNotifications: [],
    teamActivity: [],
  };
}

function getIdFieldForArrayModule(mod: SyncArrayModule): string {
  return mod === 'crmHistory' ? 'eventKey' : 'id';
}

export function applyConfirmedRecordToSnapshot(
  current: WorkspaceBackupSnapshot | null,
  input: {
    workspaceId: string;
    module: string;
    recordId: string;
    opType: string;
    data: Record<string, unknown> | null | undefined;
    isDeleted?: boolean;
  }
): WorkspaceBackupSnapshot {
  const nowIso = new Date().toISOString();
  const base: WorkspaceBackupSnapshot = current
    ? { ...current }
    : createEmptyWorkspaceSnapshot(input.workspaceId, nowIso);
  const deleted = Boolean(input.isDeleted) || input.opType === 'delete';

  if (input.module === 'workspace') {
    if (!deleted && input.data && typeof input.data === 'object') {
      base.workspace = {
        ...(base.workspace as unknown as Record<string, unknown>),
        ...input.data,
        id: input.workspaceId,
      } as unknown as WorkspaceBackupSnapshot['workspace'];
    }
    base.exportedAt = nowIso;
    return base;
  }

  if (input.module === 'teamSettings') {
    if (!deleted && input.data && typeof input.data === 'object') {
      base.teamSettings = {
        ...(base.teamSettings as unknown as Record<string, unknown> | undefined),
        ...input.data,
      } as unknown as WorkspaceBackupSnapshot['teamSettings'];
    }
    base.exportedAt = nowIso;
    return base;
  }

  if ((SYNC_ARRAY_MODULES as readonly string[]).includes(input.module)) {
    const mod = input.module as SyncArrayModule;
    const idField = getIdFieldForArrayModule(mod);
    const existingList = Array.isArray(base[mod])
      ? ([...(base[mod] as unknown[])] as Array<Record<string, unknown>>)
      : [];

    if (deleted) {
      const nextList = existingList.filter(
        (item) => String(item?.[idField] ?? item?.id ?? '') !== input.recordId
      );
      (base as unknown as Record<string, unknown>)[mod] = nextList;
    } else if (input.data && typeof input.data === 'object') {
      const nextItem: Record<string, unknown> = {
        ...input.data,
        [idField]: input.data[idField] ?? input.recordId,
      };
      const isRestoreOp = input.opType === 'restore' || nextItem.deletedAt === null;
      if (isRestoreOp) {
        delete nextItem.deletedAt;
      }
      const idx = existingList.findIndex(
        (item) => String(item?.[idField] ?? item?.id ?? '') === input.recordId
      );
      if (idx >= 0) {
        const prevItem = { ...existingList[idx] };
        if (isRestoreOp) {
          delete prevItem.deletedAt;
        }
        existingList[idx] = { ...prevItem, ...nextItem };
      } else {
        existingList.push(nextItem);
      }
      (base as unknown as Record<string, unknown>)[mod] = existingList;
    }
    base.exportedAt = nowIso;
    return base;
  }

  return base;
}

export interface RestorePendingRecordLike {
  module: string;
  recordId: string;
  currentRevision: number;
  isDeleted?: boolean;
  data?: Record<string, unknown>;
}

export function buildRevisionMapFromRestore(
  pendingRecords?: RestorePendingRecordLike[] | null
): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(pendingRecords)) return map;
  for (const rec of pendingRecords) {
    if (
      rec &&
      typeof rec.module === 'string' &&
      typeof rec.recordId === 'string' &&
      typeof rec.currentRevision === 'number' &&
      Number.isFinite(rec.currentRevision) &&
      rec.currentRevision >= 0
    ) {
      map.set(recordRevisionKey(rec.module, rec.recordId), rec.currentRevision);
    }
  }
  return map;
}

export function stripDatesToJsonPayload(
  payload: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {};
  try {
    return JSON.parse(
      JSON.stringify(payload, (_k, v) => (v instanceof Date ? v.toISOString() : v))
    ) as Record<string, unknown>;
  } catch {
    return { ...payload };
  }
}

export function deriveRecordPayloadFromSnapshot(
  snapshot: WorkspaceBackupSnapshot | null | undefined,
  module: string,
  recordId: string
): Record<string, unknown> | null {
  if (!snapshot) return null;
  if (module === 'workspace' && snapshot.workspace) {
    return stripDatesToJsonPayload(snapshot.workspace as unknown as Record<string, unknown>);
  }
  if (module === 'teamSettings' && snapshot.teamSettings) {
    return stripDatesToJsonPayload(snapshot.teamSettings as unknown as Record<string, unknown>);
  }
  if ((SYNC_ARRAY_MODULES as readonly string[]).includes(module)) {
    const mod = module as SyncArrayModule;
    const idField = getIdFieldForArrayModule(mod);
    const list = snapshot[mod];
    if (!Array.isArray(list)) return null;
    const match = (list as Array<Record<string, unknown>>).find(
      (item) => String(item?.[idField] ?? item?.id ?? '') === recordId
    );
    return match ? stripDatesToJsonPayload(match) : null;
  }
  return null;
}
