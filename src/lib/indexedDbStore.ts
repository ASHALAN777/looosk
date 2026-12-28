import type {
  AttachmentOrphanRecoveryRecord,
  ByosMigrationState,
  ConflictCopyRecord,
  CrmFileLink,
  StorageProviderId,
  StorageQuotaStatus,
  SyncQueueOperation,
  WorkspaceBackupSnapshot,
} from '../types/crm';

export const QUOTA_EXCEEDED_MESSAGE =
  'Your browser storage is running low. Connect your storage provider and synchronize your data before continuing to create more records.';

export const STORAGE_UNAVAILABLE_MESSAGE =
  'Browser local storage is unavailable or restricted in this browsing session. Connect a storage provider or use a standard browser window before making changes.';

export const CACHE_CORRUPTION_MESSAGE =
  'Some locally stored workspace data appears incomplete or corrupted. Existing local records have been preserved—recover from a backup or reconnect your storage provider.';

export class LocalStorageQuotaError extends Error {
  readonly code = 'QUOTA_EXCEEDED';

  constructor(message = QUOTA_EXCEEDED_MESSAGE) {
    super(message);
    this.name = 'LocalStorageQuotaError';
  }
}

export class LocalStorageUnavailableError extends Error {
  readonly code = 'STORAGE_UNAVAILABLE';

  constructor(message = STORAGE_UNAVAILABLE_MESSAGE) {
    super(message);
    this.name = 'LocalStorageUnavailableError';
  }
}

export class CacheCorruptionError extends Error {
  readonly code = 'CACHE_CORRUPTED';
  readonly workspaceKey: string;

  constructor(message = CACHE_CORRUPTION_MESSAGE, workspaceKey = '') {
    super(message);
    this.name = 'CacheCorruptionError';
    this.workspaceKey = workspaceKey;
  }
}

export interface CachedWorkspaceRecord {
  workspaceKey: string;
  snapshot: WorkspaceBackupSnapshot;
  localRevision: number;
  syncedRevision: number;
  activeProviderId: StorageProviderId;
  remoteFileId?: string;
  remoteUpdatedAt?: string;
  dirty: boolean;
  updatedAt: string;
}

export interface LocalVaultFileRecord {
  id: string;
  workspaceKey?: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  data: ArrayBuffer;
}

export interface PreviewBlobCacheEntry {
  cacheKey: string;
  workspaceKey: string;
  attachmentId: string;
  mimeType: string;
  sizeBytes: number;
  data: ArrayBuffer;
  cachedAtMs: number;
  expiresAtMs: number;
}

export interface StoredCrmHistoryRecord {
  id: string;
  workspaceKey: string;
  eventKey: string;
  entityKind: 'contact' | 'company' | 'deal' | 'activity' | 'quote' | 'team';
  entityId: string;
  entityLabel: string;
  action: string;
  actorUid?: string;
  actorName?: string;
  timestampIso: string | null;
  details?: string;
  stage?: string;
  outcome?: 'Won' | 'Lost' | 'Open';
  currencyCode?: string;
  value?: number;
}

export interface PartitionCacheEntry {
  cacheKey: string;
  workspaceKey: string;
  relativePath: string;
  content: string;
  versionToken?: string;
  cachedAt: string;
}

export const INDEXED_DB_NAME = 'veylo_crm_byos_v1';
export const LEGACY_INDEXED_DB_NAME = 'kestrel_crm_byos_v1';
const DB_NAME = INDEXED_DB_NAME;
const DB_VERSION = 6;
const STORE_NAME = 'workspaces';
const FILES_STORE_NAME = 'byos_files';
const SYNC_QUEUE_STORE = 'sync_queue';
const CONFLICTS_STORE = 'conflict_copies';
const LOCAL_HANDLES_STORE = 'local_handles';
const PARTITION_CACHE_STORE = 'partition_cache';
const ATTACHMENT_ORPHAN_STORE = 'attachment_orphans';
const PREVIEW_CACHE_STORE = 'attachment_preview_cache';
const MIGRATION_STATE_STORE = 'migration_state';
const CRM_HISTORY_STORE = 'crm_history';

const ALL_OBJECT_STORES = [
  STORE_NAME,
  FILES_STORE_NAME,
  SYNC_QUEUE_STORE,
  CONFLICTS_STORE,
  LOCAL_HANDLES_STORE,
  PARTITION_CACHE_STORE,
  ATTACHMENT_ORPHAN_STORE,
  PREVIEW_CACHE_STORE,
  MIGRATION_STATE_STORE,
  CRM_HISTORY_STORE,
] as const;

const MAX_MEMORY_FILE_CACHE_BYTES = 25 * 1024 * 1024;
const MAX_PREVIEW_CACHE_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_SINGLE_PREVIEW_CACHE_BYTES = 10 * 1024 * 1024;
const PREVIEW_CACHE_TTL_MS = 15 * 60 * 1000;
const QUOTA_PRESSURE_THRESHOLD = 0.95;
const IDB_OPEN_BLOCKED_TIMEOUT_MS = 1500;

const memoryFallback = new Map<string, CachedWorkspaceRecord>();
const fileMemoryFallback = new Map<string, LocalVaultFileRecord>();
const syncQueueMemoryFallback = new Map<string, SyncQueueOperation>();
const conflictMemoryFallback = new Map<string, ConflictCopyRecord>();
const localHandlesMemoryFallback = new Map<string, FileSystemDirectoryHandle>();
const partitionCacheMemoryFallback = new Map<string, PartitionCacheEntry>();
const orphanRecoveryMemoryFallback = new Map<string, AttachmentOrphanRecoveryRecord>();
const previewBlobCacheMemoryFallback = new Map<string, PreviewBlobCacheEntry>();
const migrationStateMemoryFallback = new Map<string, ByosMigrationState>();
const crmHistoryMemoryFallback = new Map<string, StoredCrmHistoryRecord[]>();

const workspaceWriteChains = new Map<string, Promise<unknown>>();
const workspaceSeqCounters = new Map<string, number>();
const inProcessMigrationLocks = new Map<string, { ownerId: string; expiresAtMs: number }>();

type QuotaListener = (status: StorageQuotaStatus) => void;
const quotaListeners = new Set<QuotaListener>();
let lastQuotaStatus: StorageQuotaStatus = { exceeded: false };

let dbOpenPromise: Promise<IDBDatabase> | null = null;
let legacyMigrationPromise: Promise<{ migratedStores: number; migratedRecords: number }> | null = null;

export interface IndexedDbTestOptions {
  simulateUnavailable?: boolean;
  simulateQuotaExceeded?: boolean;
  corruptedWorkspaceKeys?: string[];
  simulateEstimate?: { usage: number; quota: number } | null;
}

let testOptions: IndexedDbTestOptions = {};

export function setIndexedDbTestOptions(opts: IndexedDbTestOptions): void {
  testOptions = { ...opts };
}

export function resetIndexedDbTestState(): void {
  testOptions = {};
  memoryFallback.clear();
  fileMemoryFallback.clear();
  syncQueueMemoryFallback.clear();
  conflictMemoryFallback.clear();
  localHandlesMemoryFallback.clear();
  partitionCacheMemoryFallback.clear();
  orphanRecoveryMemoryFallback.clear();
  previewBlobCacheMemoryFallback.clear();
  migrationStateMemoryFallback.clear();
  crmHistoryMemoryFallback.clear();
  workspaceWriteChains.clear();
  workspaceSeqCounters.clear();
  inProcessMigrationLocks.clear();
  lastQuotaStatus = { exceeded: false };
  dbOpenPromise = null;
  legacyMigrationPromise = null;
}

export function buildPartitionKey(workspaceId: string, uid?: string | null): string {
  const cleanWs = (workspaceId || 'local').trim() || 'local';
  const cleanUid = (uid || '').trim();
  if (!cleanUid || cleanWs === 'local') {
    return cleanWs;
  }
  if (cleanWs.startsWith(`${cleanUid}::`)) {
    return cleanWs;
  }
  return `${cleanUid}::${cleanWs}`;
}

function isBrowserContext(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { document?: unknown }).document !== 'undefined'
  );
}

function hasIndexedDb(): boolean {
  return isBrowserContext() && typeof window.indexedDB !== 'undefined' && Boolean(window.indexedDB);
}

function isQuotaError(err: unknown): boolean {
  return (
    err instanceof LocalStorageQuotaError ||
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22)) ||
    (err instanceof Error && /quota|storage full|ns_error_dom_quota_reached/i.test(err.message))
  );
}

function isStorageAccessDeniedError(err: unknown): boolean {
  if (err instanceof LocalStorageUnavailableError) return true;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'SecurityError' || err.name === 'InvalidStateError';
  }
  return (
    err instanceof Error &&
    /securityerror|storage.*restricted|indexeddb.*unavailable|private browsing/i.test(err.message)
  );
}

export function emitStorageStatus(status: StorageQuotaStatus): void {
  lastQuotaStatus = status;
  for (const listener of quotaListeners) {
    listener(lastQuotaStatus);
  }
}

export function onStorageQuotaChange(listener: QuotaListener): () => void {
  quotaListeners.add(listener);
  if (lastQuotaStatus.exceeded) {
    listener(lastQuotaStatus);
  }
  return () => {
    quotaListeners.delete(listener);
  };
}

export function getStorageQuotaStatus(): StorageQuotaStatus {
  return lastQuotaStatus;
}

function notifyQuotaError(err: unknown): void {
  if (!isQuotaError(err)) return;
  // Never automatically delete CRM records or queues to free capacity.
  emitStorageStatus({
    exceeded: true,
    reason: 'quota',
    message: QUOTA_EXCEEDED_MESSAGE,
    occurredAt: new Date().toISOString(),
  });
}

export function clearStorageQuotaWarning(): void {
  emitStorageStatus({ exceeded: false });
}

export async function checkBrowserStorageCapacity(): Promise<{
  ok: boolean;
  usageBytes?: number;
  quotaBytes?: number;
  usageRatio?: number;
}> {
  if (testOptions.simulateUnavailable) {
    emitStorageStatus({
      exceeded: true,
      reason: 'restricted',
      message: STORAGE_UNAVAILABLE_MESSAGE,
      occurredAt: new Date().toISOString(),
    });
    throw new LocalStorageUnavailableError();
  }
  if (testOptions.simulateQuotaExceeded) {
    emitStorageStatus({
      exceeded: true,
      reason: 'quota',
      message: QUOTA_EXCEEDED_MESSAGE,
      occurredAt: new Date().toISOString(),
      usageRatio: 0.99,
    });
    throw new LocalStorageQuotaError(QUOTA_EXCEEDED_MESSAGE);
  }

  let estimate: { usage?: number; quota?: number } | null = testOptions.simulateEstimate ?? null;
  if (
    !estimate &&
    typeof navigator !== 'undefined' &&
    navigator.storage &&
    typeof navigator.storage.estimate === 'function'
  ) {
    try {
      estimate = await navigator.storage.estimate();
    } catch {
      estimate = null;
    }
  }

  if (
    estimate &&
    typeof estimate.usage === 'number' &&
    typeof estimate.quota === 'number' &&
    estimate.quota > 0
  ) {
    const ratio = estimate.usage / estimate.quota;
    if (ratio >= QUOTA_PRESSURE_THRESHOLD) {
      emitStorageStatus({
        exceeded: true,
        reason: 'quota',
        message: QUOTA_EXCEEDED_MESSAGE,
        occurredAt: new Date().toISOString(),
        usageBytes: estimate.usage,
        quotaBytes: estimate.quota,
        usageRatio: ratio,
      });
      throw new LocalStorageQuotaError(QUOTA_EXCEEDED_MESSAGE);
    }
    return {
      ok: true,
      usageBytes: estimate.usage,
      quotaBytes: estimate.quota,
      usageRatio: ratio,
    };
  }
  return { ok: true };
}

export function validateCachedWorkspaceRecord(
  record: unknown,
  expectedWorkspaceKey?: string
): CachedWorkspaceRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new CacheCorruptionError(CACHE_CORRUPTION_MESSAGE, expectedWorkspaceKey || '');
  }
  const rec = record as Partial<CachedWorkspaceRecord>;
  const key = typeof rec.workspaceKey === 'string' ? rec.workspaceKey : expectedWorkspaceKey || '';
  if (key && testOptions.corruptedWorkspaceKeys?.includes(key)) {
    throw new CacheCorruptionError(CACHE_CORRUPTION_MESSAGE, key);
  }
  if (
    typeof rec.workspaceKey !== 'string' ||
    !rec.workspaceKey.trim() ||
    (Boolean(expectedWorkspaceKey) && rec.workspaceKey !== expectedWorkspaceKey) ||
    typeof rec.localRevision !== 'number' ||
    !Number.isFinite(rec.localRevision) ||
    !rec.snapshot ||
    typeof rec.snapshot !== 'object' ||
    Array.isArray(rec.snapshot) ||
    !rec.snapshot.workspace ||
    typeof rec.snapshot.workspace !== 'object'
  ) {
    throw new CacheCorruptionError(CACHE_CORRUPTION_MESSAGE, key);
  }
  const collectionKeys: Array<keyof WorkspaceBackupSnapshot> = [
    'companies',
    'contacts',
    'deals',
    'activities',
    'campaigns',
    'quotes',
    'bookingLinks',
    'teamMembers',
  ];
  for (const col of collectionKeys) {
    const val = rec.snapshot[col];
    if (val !== undefined && !Array.isArray(val)) {
      throw new CacheCorruptionError(
        `${CACHE_CORRUPTION_MESSAGE} (Invalid "${col}" section.)`,
        key
      );
    }
  }
  return rec as CachedWorkspaceRecord;
}

export async function withWorkspaceWriteLock<T>(
  workspaceKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const lockKey = workspaceKey || 'local';
  const previous = workspaceWriteChains.get(lockKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  workspaceWriteChains.set(lockKey, next);
  try {
    return await next;
  } finally {
    if (workspaceWriteChains.get(lockKey) === next) {
      workspaceWriteChains.delete(lockKey);
    }
  }
}

export async function evictRebuildableCaches(workspaceKey?: string): Promise<number> {
  let evicted = 0;
  for (const [key, entry] of partitionCacheMemoryFallback.entries()) {
    if (!workspaceKey || entry.workspaceKey === workspaceKey) {
      partitionCacheMemoryFallback.delete(key);
      evicted += 1;
    }
  }
  clearVaultMemoryCache(workspaceKey);
  await clearPreviewBlobCache(workspaceKey);

  if (hasIndexedDb()) {
    try {
      const db = await openDatabase();
      if (db.objectStoreNames.contains(PARTITION_CACHE_STORE)) {
        await new Promise<void>((resolve) => {
          const tx = db.transaction(PARTITION_CACHE_STORE, 'readwrite');
          const store = tx.objectStore(PARTITION_CACHE_STORE);
          if (!workspaceKey) {
            store.clear();
          } else {
            const idx = store.index('by_workspace');
            const req = idx.getAllKeys(IDBKeyRange.only(workspaceKey));
            req.onsuccess = () => {
              const keys = (req.result || []) as IDBValidKey[];
              for (const k of keys) {
                store.delete(k);
                evicted += 1;
              }
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      }
    } catch {
      // Rebuildable caches only; never clears CRM records or pending queues
    }
  }
  return evicted;
}

function resetDbPromise(): void {
  dbOpenPromise = null;
}

function assertWritableBrowserStorage(): void {
  if (testOptions.simulateUnavailable) {
    emitStorageStatus({
      exceeded: true,
      reason: 'restricted',
      message: STORAGE_UNAVAILABLE_MESSAGE,
      occurredAt: new Date().toISOString(),
    });
    throw new LocalStorageUnavailableError();
  }
  if (isBrowserContext() && !hasIndexedDb()) {
    emitStorageStatus({
      exceeded: true,
      reason: 'restricted',
      message: STORAGE_UNAVAILABLE_MESSAGE,
      occurredAt: new Date().toISOString(),
    });
    throw new LocalStorageUnavailableError();
  }
}

function openLegacyReadonlyIfPresent(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    const attemptOpen = () => {
      let abortedNewCreation = false;
      let req: IDBOpenDBRequest;
      try {
        req = window.indexedDB.open(LEGACY_INDEXED_DB_NAME);
      } catch {
        done(null);
        return;
      }
      req.onupgradeneeded = (event) => {
        if ((event as IDBVersionChangeEvent).oldVersion === 0) {
          abortedNewCreation = true;
          try {
            req.transaction?.abort();
          } catch {
            // ignore abort error
          }
        }
      };
      req.onsuccess = () => {
        if (abortedNewCreation) {
          try {
            req.result.close();
          } catch {
            // ignore
          }
          done(null);
          return;
        }
        done(req.result);
      };
      req.onerror = () => done(null);
      req.onblocked = () => done(null);
    };

    if (typeof window.indexedDB.databases === 'function') {
      window.indexedDB
        .databases()
        .then((dbs) => {
          const exists = dbs.some((d) => d.name === LEGACY_INDEXED_DB_NAME);
          if (!exists) {
            done(null);
            return;
          }
          attemptOpen();
        })
        .catch(() => attemptOpen());
    } else {
      attemptOpen();
    }
  });
}

function getRecordKeyForStore(storeName: string, record: unknown): IDBValidKey | null {
  if (!record || typeof record !== 'object') return null;
  const rec = record as Record<string, unknown>;
  if (
    storeName === STORE_NAME ||
    storeName === LOCAL_HANDLES_STORE ||
    storeName === MIGRATION_STATE_STORE
  ) {
    return typeof rec.workspaceKey === 'string' ? rec.workspaceKey : null;
  }
  if (storeName === PARTITION_CACHE_STORE || storeName === PREVIEW_CACHE_STORE) {
    return typeof rec.cacheKey === 'string' ? rec.cacheKey : null;
  }
  if (storeName === ATTACHMENT_ORPHAN_STORE) {
    return typeof rec.attachmentId === 'string' ? rec.attachmentId : null;
  }
  return typeof rec.id === 'string' ? rec.id : null;
}

/**
 * Copies records from the legacy `kestrel_crm_byos_v1` IndexedDB database into
 * `veylo_crm_byos_v1` strictly when absent in the target database, leaving the
 * legacy database untouched (non-destructive migration).
 */
export async function migrateLegacyIndexedDbNonDestructive(
  targetDb?: IDBDatabase
): Promise<{ migratedStores: number; migratedRecords: number }> {
  if (!hasIndexedDb() || testOptions.simulateUnavailable) {
    return { migratedStores: 0, migratedRecords: 0 };
  }
  let legacyDb: IDBDatabase | null = null;
  try {
    legacyDb = await openLegacyReadonlyIfPresent();
    if (!legacyDb || legacyDb.objectStoreNames.length === 0) {
      return { migratedStores: 0, migratedRecords: 0 };
    }
    const db = targetDb || (await openDatabase());
    let migratedStores = 0;
    let migratedRecords = 0;

    for (const storeName of ALL_OBJECT_STORES) {
      if (
        !legacyDb.objectStoreNames.contains(storeName) ||
        !db.objectStoreNames.contains(storeName)
      ) {
        continue;
      }
      const legacyRecords = await new Promise<unknown[]>((resolve) => {
        try {
          const tx = legacyDb!.transaction(storeName, 'readonly');
          const store = tx.objectStore(storeName);
          const req = store.getAll();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
      if (legacyRecords.length === 0) continue;

      const copiedForStore = await new Promise<number>((resolve) => {
        try {
          const tx = db.transaction(storeName, 'readwrite');
          const targetStore = tx.objectStore(storeName);
          let copiedCount = 0;
          for (const rec of legacyRecords) {
            const key = getRecordKeyForStore(storeName, rec);
            if (key === null) continue;
            const existsReq = targetStore.get(key);
            existsReq.onsuccess = () => {
              if (existsReq.result === undefined) {
                try {
                  targetStore.put(rec);
                  copiedCount += 1;
                } catch {
                  // Ignore single-record copy failures; keep legacy intact
                }
              }
            };
          }
          tx.oncomplete = () => resolve(copiedCount);
          tx.onerror = () => resolve(0);
          tx.onabort = () => resolve(0);
        } catch {
          resolve(0);
        }
      });

      if (copiedForStore > 0) {
        migratedStores += 1;
        migratedRecords += copiedForStore;
      }
    }

    return { migratedStores, migratedRecords };
  } catch {
    return { migratedStores: 0, migratedRecords: 0 };
  } finally {
    if (legacyDb) {
      try {
        legacyDb.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function openDatabase(): Promise<IDBDatabase> {
  if (testOptions.simulateUnavailable) {
    return Promise.reject(new LocalStorageUnavailableError());
  }
  if (!hasIndexedDb()) {
    return Promise.reject(new LocalStorageUnavailableError());
  }
  if (dbOpenPromise) {
    return dbOpenPromise;
  }
  dbOpenPromise = new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (blockedTimer) {
        clearTimeout(blockedTimer);
        blockedTimer = null;
      }
    };
    const failOpen = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimer();
      resetDbPromise();
      reject(err instanceof Error ? err : new LocalStorageUnavailableError(String(err)));
    };

    let req: IDBOpenDBRequest;
    try {
      req = window.indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      failOpen(isStorageAccessDeniedError(err) ? new LocalStorageUnavailableError() : err);
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'workspaceKey' });
      }

      if (!db.objectStoreNames.contains(FILES_STORE_NAME)) {
        const filesStore = db.createObjectStore(FILES_STORE_NAME, { keyPath: 'id' });
        filesStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      } else if (tx) {
        const filesStore = tx.objectStore(FILES_STORE_NAME);
        if (!filesStore.indexNames.contains('by_workspace')) {
          filesStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains(SYNC_QUEUE_STORE)) {
        const queueStore = db.createObjectStore(SYNC_QUEUE_STORE, { keyPath: 'id' });
        queueStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      }

      if (!db.objectStoreNames.contains(CONFLICTS_STORE)) {
        const conflictStore = db.createObjectStore(CONFLICTS_STORE, { keyPath: 'id' });
        conflictStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      }

      if (!db.objectStoreNames.contains(LOCAL_HANDLES_STORE)) {
        db.createObjectStore(LOCAL_HANDLES_STORE, { keyPath: 'workspaceKey' });
      }

      if (!db.objectStoreNames.contains(PARTITION_CACHE_STORE)) {
        const partStore = db.createObjectStore(PARTITION_CACHE_STORE, { keyPath: 'cacheKey' });
        partStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      }

      if (!db.objectStoreNames.contains(ATTACHMENT_ORPHAN_STORE)) {
        const orphanStore = db.createObjectStore(ATTACHMENT_ORPHAN_STORE, {
          keyPath: 'attachmentId',
        });
        orphanStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      }

      if (!db.objectStoreNames.contains(PREVIEW_CACHE_STORE)) {
        const previewStore = db.createObjectStore(PREVIEW_CACHE_STORE, { keyPath: 'cacheKey' });
        previewStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      }

      if (!db.objectStoreNames.contains(MIGRATION_STATE_STORE)) {
        db.createObjectStore(MIGRATION_STATE_STORE, { keyPath: 'workspaceKey' });
      }

      if (!db.objectStoreNames.contains(CRM_HISTORY_STORE)) {
        const histStore = db.createObjectStore(CRM_HISTORY_STORE, { keyPath: 'id' });
        histStore.createIndex('by_workspace', 'workspaceKey', { unique: false });
      }
    };

    req.onblocked = () => {
      if (blockedTimer) return;
      blockedTimer = setTimeout(() => {
        failOpen(
          new LocalStorageUnavailableError(
            'Local storage update is blocked by another open tab. Close duplicate tabs and try again.'
          )
        );
      }, IDB_OPEN_BLOCKED_TIMEOUT_MS);
    };

    req.onsuccess = () => {
      if (settled) {
        try {
          req.result.close();
        } catch {
          // ignore
        }
        return;
      }
      settled = true;
      clearTimer();
      const db = req.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // ignore close errors
        }
        resetDbPromise();
      };
      db.onclose = () => {
        resetDbPromise();
      };
      if (!legacyMigrationPromise) {
        legacyMigrationPromise = migrateLegacyIndexedDbNonDestructive(db);
      }
      legacyMigrationPromise
        .catch(() => ({ migratedStores: 0, migratedRecords: 0 }))
        .then(() => resolve(db));
    };

    req.onerror = () => {
      const err = req.error || new Error('Failed to open IndexedDB cache.');
      failOpen(isStorageAccessDeniedError(err) ? new LocalStorageUnavailableError() : err);
    };
  });
  return dbOpenPromise;
}

async function runSingleStoreTx<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let resultValue: T;
    let hasResult = false;
    const req = fn(store);
    req.onsuccess = () => {
      resultValue = req.result;
      hasResult = true;
      if (mode === 'readonly') {
        resolve(resultValue);
      }
    };
    req.onerror = () => {
      reject(req.error || new Error(`IndexedDB operation failed on ${storeName}.`));
    };
    tx.oncomplete = () => {
      if (mode !== 'readonly') {
        resolve(hasResult ? resultValue : (undefined as T));
      }
    };
    tx.onabort = () => {
      reject(tx.error || new LocalStorageUnavailableError(`IndexedDB transaction aborted on ${storeName}.`));
    };
    tx.onerror = () => {
      reject(tx.error || new Error(`IndexedDB transaction error on ${storeName}.`));
    };
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  let db = await openDatabase();
  try {
    return await runSingleStoreTx(db, storeName, mode, fn);
  } catch (err) {
    if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'InvalidStateError') {
      resetDbPromise();
      db = await openDatabase();
      return await runSingleStoreTx(db, storeName, mode, fn);
    }
    if (isQuotaError(err)) {
      notifyQuotaError(err);
      throw new LocalStorageQuotaError(QUOTA_EXCEEDED_MESSAGE);
    }
    if (isStorageAccessDeniedError(err)) {
      throw new LocalStorageUnavailableError();
    }
    throw err;
  }
}

async function withMultiStoreTx<T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  fn: (stores: Record<string, IDBObjectStore>, tx: IDBTransaction) => void | Promise<T>
): Promise<T | undefined> {
  const exec = async (db: IDBDatabase): Promise<T | undefined> => {
    const activeStores = storeNames.filter((name) => db.objectStoreNames.contains(name));
    if (activeStores.length === 0) {
      throw new LocalStorageUnavailableError('Required local database stores are unavailable.');
    }
    return new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(activeStores, mode);
      const stores: Record<string, IDBObjectStore> = {};
      for (const name of activeStores) {
        stores[name] = tx.objectStore(name);
      }
      let returnedValue: T | undefined;
      tx.oncomplete = () => resolve(returnedValue);
      tx.onabort = () =>
        reject(tx.error || new LocalStorageUnavailableError('Local database transaction aborted.'));
      tx.onerror = () =>
        reject(tx.error || new Error('Local database transaction failed.'));

      try {
        const maybe = fn(stores, tx);
        if (maybe && typeof (maybe as Promise<T>).then === 'function') {
          (maybe as Promise<T>)
            .then((val) => {
              returnedValue = val;
            })
            .catch((err) => {
              try {
                tx.abort();
              } catch {
                // ignore abort errors
              }
              reject(err);
            });
        }
      } catch (err) {
        try {
          tx.abort();
        } catch {
          // ignore abort errors
        }
        reject(err);
      }
    });
  };

  let db = await openDatabase();
  try {
    return await exec(db);
  } catch (err) {
    if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'InvalidStateError') {
      resetDbPromise();
      db = await openDatabase();
      return await exec(db);
    }
    if (isQuotaError(err)) {
      notifyQuotaError(err);
      throw new LocalStorageQuotaError(QUOTA_EXCEEDED_MESSAGE);
    }
    if (isStorageAccessDeniedError(err)) {
      throw new LocalStorageUnavailableError();
    }
    throw err;
  }
}

function pruneFileMemoryCacheIfNeeded(): void {
  let totalBytes = 0;
  for (const rec of fileMemoryFallback.values()) {
    totalBytes += rec.sizeBytes || rec.data.byteLength || 0;
  }
  if (totalBytes <= MAX_MEMORY_FILE_CACHE_BYTES) return;
  for (const [id, rec] of fileMemoryFallback.entries()) {
    fileMemoryFallback.delete(id);
    totalBytes -= rec.sizeBytes || rec.data.byteLength || 0;
    if (totalBytes <= MAX_MEMORY_FILE_CACHE_BYTES) break;
  }
}

export function clearVaultMemoryCache(workspaceKey?: string): void {
  if (!workspaceKey) {
    fileMemoryFallback.clear();
    return;
  }
  for (const [id, rec] of fileMemoryFallback.entries()) {
    if (!rec.workspaceKey || rec.workspaceKey === workspaceKey) {
      fileMemoryFallback.delete(id);
    }
  }
}

export async function loadCachedWorkspace(
  workspaceKey: string
): Promise<CachedWorkspaceRecord | null> {
  if (!workspaceKey) return null;
  if (testOptions.corruptedWorkspaceKeys?.includes(workspaceKey)) {
    throw new CacheCorruptionError(CACHE_CORRUPTION_MESSAGE, workspaceKey);
  }
  if (testOptions.simulateUnavailable) {
    throw new LocalStorageUnavailableError();
  }
  if (!hasIndexedDb()) {
    if (isBrowserContext()) {
      throw new LocalStorageUnavailableError();
    }
    const mem = memoryFallback.get(workspaceKey) ?? null;
    return mem ? validateCachedWorkspaceRecord(mem, workspaceKey) : null;
  }
  const result = await withStore<CachedWorkspaceRecord | undefined>(
    STORE_NAME,
    'readonly',
    (store) => store.get(workspaceKey)
  );
  if (!result) return null;
  return validateCachedWorkspaceRecord(result, workspaceKey);
}

export async function saveCachedWorkspace(
  record: CachedWorkspaceRecord
): Promise<CachedWorkspaceRecord> {
  assertWritableBrowserStorage();
  await checkBrowserStorageCapacity();
  return withWorkspaceWriteLock(record.workspaceKey, async () => {
    validateCachedWorkspaceRecord(record, record.workspaceKey);
    if (!hasIndexedDb()) {
      memoryFallback.set(record.workspaceKey, record);
      return record;
    }
    await withStore(STORE_NAME, 'readwrite', (store) => store.put(record));
    memoryFallback.set(record.workspaceKey, record);
    return record;
  });
}

async function allocateNextSequence(workspaceKey: string): Promise<number> {
  const existing = workspaceSeqCounters.get(workspaceKey);
  if (typeof existing === 'number') {
    const next = existing + 1;
    workspaceSeqCounters.set(workspaceKey, next);
    return next;
  }
  const ops = await getPendingSyncOperations(workspaceKey).catch(() => [] as SyncQueueOperation[]);
  let maxSeq = 0;
  for (const op of ops) {
    if (typeof op.sequence === 'number' && op.sequence > maxSeq) {
      maxSeq = op.sequence;
    }
  }
  const next = Math.max(maxSeq + 1, ops.length + 1);
  workspaceSeqCounters.set(workspaceKey, next);
  return next;
}

export async function commitWorkspaceMutationAtomic(params: {
  workspaceKey: string;
  snapshot: WorkspaceBackupSnapshot;
  activeProviderId: StorageProviderId;
  syncOperation?: Omit<SyncQueueOperation, 'id' | 'createdAt' | 'retryCount' | 'status' | 'sequence' | 'workspaceKey'> & {
    id?: string;
    workspaceKey?: string;
    createdAt?: string;
    retryCount?: number;
    status?: SyncQueueOperation['status'];
  };
  historyEvent?: StoredCrmHistoryRecord;
}): Promise<{
  cachedRecord: CachedWorkspaceRecord;
  syncOp: SyncQueueOperation | null;
}> {
  assertWritableBrowserStorage();
  await checkBrowserStorageCapacity();

  return withWorkspaceWriteLock(params.workspaceKey, async () => {
    const existing = await loadCachedWorkspace(params.workspaceKey).catch((err) => {
      if (err instanceof CacheCorruptionError) throw err;
      return null;
    });
    const nextRevision = (existing?.localRevision ?? 0) + 1;
    const cachedRecord: CachedWorkspaceRecord = {
      workspaceKey: params.workspaceKey,
      snapshot: params.snapshot,
      localRevision: nextRevision,
      syncedRevision: existing?.syncedRevision ?? 0,
      activeProviderId: params.activeProviderId,
      remoteFileId: existing?.remoteFileId,
      remoteUpdatedAt: existing?.remoteUpdatedAt,
      dirty: true,
      updatedAt: params.snapshot.exportedAt || new Date().toISOString(),
    };
    validateCachedWorkspaceRecord(cachedRecord, params.workspaceKey);

    let syncOp: SyncQueueOperation | null = null;
    if (params.syncOperation) {
      const seq = await allocateNextSequence(params.workspaceKey);
      syncOp = {
        id:
          params.syncOperation.id ||
          `sync_${Date.now()}_${seq}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceKey: params.workspaceKey,
        entityType: params.syncOperation.entityType,
        operation: params.syncOperation.operation,
        recordId: params.syncOperation.recordId,
        payload: params.syncOperation.payload,
        createdAt: params.syncOperation.createdAt || new Date().toISOString(),
        sequence: seq,
        retryCount: params.syncOperation.retryCount ?? 0,
        status: params.syncOperation.status || 'pending',
        lastError: params.syncOperation.lastError,
        nextAttemptAt: params.syncOperation.nextAttemptAt,
      };
    }

    if (!hasIndexedDb()) {
      memoryFallback.set(cachedRecord.workspaceKey, cachedRecord);
      if (syncOp) {
        syncQueueMemoryFallback.set(syncOp.id, syncOp);
      }
      if (params.historyEvent) {
        const list = crmHistoryMemoryFallback.get(params.workspaceKey) || [];
        if (!list.some((item) => item.eventKey === params.historyEvent!.eventKey)) {
          crmHistoryMemoryFallback.set(params.workspaceKey, [params.historyEvent, ...list].slice(0, 2500));
        }
      }
      return { cachedRecord, syncOp };
    }

    const storesToOpen = [STORE_NAME];
    if (syncOp) storesToOpen.push(SYNC_QUEUE_STORE);
    if (params.historyEvent) storesToOpen.push(CRM_HISTORY_STORE);

    await withMultiStoreTx(storesToOpen, 'readwrite', (stores) => {
      stores[STORE_NAME].put(cachedRecord);
      if (syncOp && stores[SYNC_QUEUE_STORE]) {
        stores[SYNC_QUEUE_STORE].put(syncOp);
      }
      if (params.historyEvent && stores[CRM_HISTORY_STORE]) {
        stores[CRM_HISTORY_STORE].put(params.historyEvent);
      }
    });

    memoryFallback.set(cachedRecord.workspaceKey, cachedRecord);
    if (syncOp) {
      syncQueueMemoryFallback.set(syncOp.id, syncOp);
    }
    if (params.historyEvent) {
      const list = crmHistoryMemoryFallback.get(params.workspaceKey) || [];
      if (!list.some((item) => item.eventKey === params.historyEvent!.eventKey)) {
        crmHistoryMemoryFallback.set(params.workspaceKey, [params.historyEvent, ...list].slice(0, 2500));
      }
    }

    return { cachedRecord, syncOp };
  });
}

export async function queueLocalWorkspaceEdit(params: {
  workspaceKey: string;
  snapshot: WorkspaceBackupSnapshot;
  activeProviderId: StorageProviderId;
}): Promise<CachedWorkspaceRecord> {
  const { cachedRecord } = await commitWorkspaceMutationAtomic({
    workspaceKey: params.workspaceKey,
    snapshot: params.snapshot,
    activeProviderId: params.activeProviderId,
  });
  return cachedRecord;
}

export async function markWorkspaceSynced(params: {
  workspaceKey: string;
  syncedRevision: number;
  activeProviderId: StorageProviderId;
  remoteFileId?: string;
  remoteUpdatedAt?: string;
}): Promise<CachedWorkspaceRecord | null> {
  // Never mark a workspace as synced if no BYOS provider is connected
  if (params.activeProviderId === 'none') {
    return loadCachedWorkspace(params.workspaceKey);
  }
  return withWorkspaceWriteLock(params.workspaceKey, async () => {
    const existing = await loadCachedWorkspace(params.workspaceKey);
    if (!existing) return null;
    const dirty = existing.localRevision > params.syncedRevision;
    const updated: CachedWorkspaceRecord = {
      ...existing,
      syncedRevision: Math.max(existing.syncedRevision, params.syncedRevision),
      activeProviderId: params.activeProviderId,
      remoteFileId: params.remoteFileId ?? existing.remoteFileId,
      remoteUpdatedAt: params.remoteUpdatedAt ?? new Date().toISOString(),
      dirty,
      updatedAt: new Date().toISOString(),
    };
    if (!hasIndexedDb()) {
      assertWritableBrowserStorage();
      memoryFallback.set(updated.workspaceKey, updated);
      return updated;
    }
    await withStore(STORE_NAME, 'readwrite', (store) => store.put(updated));
    memoryFallback.set(updated.workspaceKey, updated);
    return updated;
  });
}

export async function clearCachedWorkspace(workspaceKey: string): Promise<void> {
  memoryFallback.delete(workspaceKey);
  if (!hasIndexedDb()) return;
  try {
    await withStore(STORE_NAME, 'readwrite', (store) => store.delete(workspaceKey));
  } catch {
    // Best-effort explicit clear on workspace deletion only
  }
}

/**
 * Prevents silent overwrite of uncommitted local IndexedDB edits by older remote snapshots.
 */
export function shouldOverwriteLocalWithRemote(
  localRecord: CachedWorkspaceRecord | null,
  remoteUpdatedAt: string | undefined
): boolean {
  if (!localRecord) return true;
  if (localRecord.dirty || localRecord.localRevision > localRecord.syncedRevision) {
    return false;
  }
  if (!remoteUpdatedAt) return false;
  if (!localRecord.remoteUpdatedAt) return true;
  const remoteMs = Date.parse(remoteUpdatedAt);
  const localMs = Date.parse(localRecord.remoteUpdatedAt);
  if (Number.isNaN(remoteMs)) return false;
  if (Number.isNaN(localMs)) return true;
  return remoteMs > localMs;
}

export async function saveVaultFile(
  file: File,
  workspaceKey?: string
): Promise<CrmFileLink> {
  assertWritableBrowserStorage();
  await checkBrowserStorageCapacity();
  const id = `vault_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const uploadedAt = new Date().toISOString();
  const mimeType = file.type || 'application/octet-stream';
  const buffer = await file.arrayBuffer();
  const record: LocalVaultFileRecord = {
    id,
    workspaceKey,
    name: file.name,
    mimeType,
    sizeBytes: file.size || buffer.byteLength,
    uploadedAt,
    data: buffer,
  };

  if (hasIndexedDb()) {
    await withStore(FILES_STORE_NAME, 'readwrite', (store) => store.put(record));
  }
  fileMemoryFallback.set(id, record);
  pruneFileMemoryCacheIfNeeded();

  return {
    id,
    name: record.name,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    provider: 'demo-vault',
    externalId: id,
    uploadedAt,
    linkedEntityType: 'workspace',
  };
}

export async function listVaultFiles(workspaceKey?: string): Promise<LocalVaultFileRecord[]> {
  const filterRecords = (records: LocalVaultFileRecord[]): LocalVaultFileRecord[] => {
    if (!workspaceKey) return records;
    return records.filter((rec) => !rec.workspaceKey || rec.workspaceKey === workspaceKey);
  };

  if (!hasIndexedDb()) {
    return filterRecords(Array.from(fileMemoryFallback.values()));
  }
  try {
    const records = await withStore<LocalVaultFileRecord[]>(
      FILES_STORE_NAME,
      'readonly',
      (store) => store.getAll()
    );
    return filterRecords(records || []);
  } catch {
    return filterRecords(Array.from(fileMemoryFallback.values()));
  }
}

export async function getVaultFileBlob(id: string): Promise<Blob | null> {
  const cached = fileMemoryFallback.get(id);
  if (cached) {
    return new Blob([cached.data], { type: cached.mimeType || 'application/octet-stream' });
  }
  if (!hasIndexedDb()) return null;
  try {
    const record = await withStore<LocalVaultFileRecord | undefined>(
      FILES_STORE_NAME,
      'readonly',
      (store) => store.get(id)
    );
    if (!record) return null;
    fileMemoryFallback.set(id, record);
    pruneFileMemoryCacheIfNeeded();
    return new Blob([record.data], { type: record.mimeType || 'application/octet-stream' });
  } catch {
    return null;
  }
}

export async function deleteVaultFile(id: string): Promise<void> {
  fileMemoryFallback.delete(id);
  if (!hasIndexedDb()) return;
  try {
    await withStore(FILES_STORE_NAME, 'readwrite', (store) => store.delete(id));
  } catch {
    // Already removed from fallback map
  }
}

// ---------- Persistent FIFO Sync Queue ----------

function sortQueueOpsFifo(ops: SyncQueueOperation[], workspaceKey: string): SyncQueueOperation[] {
  return ops
    .filter((op) => op.workspaceKey === workspaceKey)
    .sort((a, b) => {
      const seqA = typeof a.sequence === 'number' ? a.sequence : Number.MAX_SAFE_INTEGER;
      const seqB = typeof b.sequence === 'number' ? b.sequence : Number.MAX_SAFE_INTEGER;
      if (seqA !== seqB) return seqA - seqB;
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    });
}

export async function enqueueSyncOperation(
  input: Omit<SyncQueueOperation, 'id' | 'createdAt' | 'retryCount' | 'status'> & {
    id?: string;
    createdAt?: string;
    retryCount?: number;
    status?: SyncQueueOperation['status'];
    sequence?: number;
  }
): Promise<SyncQueueOperation> {
  assertWritableBrowserStorage();
  await checkBrowserStorageCapacity();
  return withWorkspaceWriteLock(input.workspaceKey, async () => {
    const sequence = input.sequence ?? (await allocateNextSequence(input.workspaceKey));
    const op: SyncQueueOperation = {
      id: input.id || `sync_${Date.now()}_${sequence}_${Math.random().toString(36).slice(2, 8)}`,
      workspaceKey: input.workspaceKey,
      entityType: input.entityType,
      operation: input.operation,
      recordId: input.recordId,
      payload: input.payload,
      createdAt: input.createdAt || new Date().toISOString(),
      sequence,
      retryCount: input.retryCount ?? 0,
      status: input.status || 'pending',
      lastError: input.lastError,
      nextAttemptAt: input.nextAttemptAt,
    };
    if (hasIndexedDb()) {
      await withStore(SYNC_QUEUE_STORE, 'readwrite', (store) => store.put(op));
    }
    syncQueueMemoryFallback.set(op.id, op);
    return op;
  });
}

export async function getPendingSyncOperations(
  workspaceKey: string
): Promise<SyncQueueOperation[]> {
  if (testOptions.simulateUnavailable) {
    throw new LocalStorageUnavailableError();
  }
  if (!hasIndexedDb()) {
    if (isBrowserContext()) {
      throw new LocalStorageUnavailableError();
    }
    return sortQueueOpsFifo(Array.from(syncQueueMemoryFallback.values()), workspaceKey);
  }
  const db = await openDatabase();
  const ops = await new Promise<SyncQueueOperation[]>((resolve, reject) => {
    const tx = db.transaction(SYNC_QUEUE_STORE, 'readonly');
    const store = tx.objectStore(SYNC_QUEUE_STORE);
    const index = store.index('by_workspace');
    const req = index.getAll(IDBKeyRange.only(workspaceKey));
    req.onsuccess = () => resolve((req.result as SyncQueueOperation[]) || []);
    req.onerror = () => reject(req.error || new Error('Failed to read sync queue.'));
  });
  return sortQueueOpsFifo(ops, workspaceKey);
}

export async function updateSyncOperation(op: SyncQueueOperation): Promise<SyncQueueOperation> {
  assertWritableBrowserStorage();
  if (hasIndexedDb()) {
    await withStore(SYNC_QUEUE_STORE, 'readwrite', (store) => store.put(op));
  }
  syncQueueMemoryFallback.set(op.id, op);
  return op;
}

export async function removeSyncOperation(id: string): Promise<void> {
  syncQueueMemoryFallback.delete(id);
  if (!hasIndexedDb()) return;
  await withStore(SYNC_QUEUE_STORE, 'readwrite', (store) => store.delete(id));
}

export async function clearWorkspaceSyncOperations(
  workspaceKey: string,
  options?: { upToSequence?: number }
): Promise<void> {
  const ops = await getPendingSyncOperations(workspaceKey);
  for (const op of ops) {
    if (
      options?.upToSequence !== undefined &&
      typeof op.sequence === 'number' &&
      op.sequence > options.upToSequence
    ) {
      continue;
    }
    await removeSyncOperation(op.id);
  }
}

// ---------- Conflict Copy Store (Latest Wins + Non-Destructive Conflict Copy) ----------

export async function saveConflictCopy(
  input: Omit<ConflictCopyRecord, 'id' | 'savedAt'> & { id?: string; savedAt?: string }
): Promise<ConflictCopyRecord> {
  assertWritableBrowserStorage();
  await checkBrowserStorageCapacity();
  const record: ConflictCopyRecord = {
    id: input.id || `conflict_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    workspaceKey: input.workspaceKey,
    source: input.source,
    reason: input.reason,
    savedAt: input.savedAt || new Date().toISOString(),
    localUpdatedAt: input.localUpdatedAt,
    remoteUpdatedAt: input.remoteUpdatedAt,
    snapshot: input.snapshot,
  };
  if (hasIndexedDb()) {
    await withStore(CONFLICTS_STORE, 'readwrite', (store) => store.put(record));
  }
  conflictMemoryFallback.set(record.id, record);
  return record;
}

export async function listConflictCopies(workspaceKey: string): Promise<ConflictCopyRecord[]> {
  const sortConflicts = (items: ConflictCopyRecord[]) =>
    items
      .filter((item) => item.workspaceKey === workspaceKey)
      .sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt));

  if (!hasIndexedDb()) {
    return sortConflicts(Array.from(conflictMemoryFallback.values()));
  }
  try {
    const db = await openDatabase();
    const items = await new Promise<ConflictCopyRecord[]>((resolve, reject) => {
      const tx = db.transaction(CONFLICTS_STORE, 'readonly');
      const store = tx.objectStore(CONFLICTS_STORE);
      const index = store.index('by_workspace');
      const req = index.getAll(IDBKeyRange.only(workspaceKey));
      req.onsuccess = () => resolve((req.result as ConflictCopyRecord[]) || []);
      req.onerror = () => reject(req.error || new Error('Failed to list conflict copies.'));
    });
    return sortConflicts(items);
  } catch {
    return sortConflicts(Array.from(conflictMemoryFallback.values()));
  }
}

export async function deleteConflictCopy(id: string): Promise<void> {
  conflictMemoryFallback.delete(id);
  if (!hasIndexedDb()) return;
  await withStore(CONFLICTS_STORE, 'readwrite', (store) => store.delete(id));
}

export async function clearWorkspaceConflicts(workspaceKey: string): Promise<void> {
  const items = await listConflictCopies(workspaceKey);
  for (const item of items) {
    await deleteConflictCopy(item.id);
  }
}

// ---------- Partitioned CRM History Store ----------

export async function listCrmHistoryFromStore(
  workspaceKey: string
): Promise<StoredCrmHistoryRecord[]> {
  if (!workspaceKey) return [];
  if (!hasIndexedDb()) {
    return crmHistoryMemoryFallback.get(workspaceKey) || [];
  }
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(CRM_HISTORY_STORE)) {
      return crmHistoryMemoryFallback.get(workspaceKey) || [];
    }
    const rows = await new Promise<StoredCrmHistoryRecord[]>((resolve, reject) => {
      const tx = db.transaction(CRM_HISTORY_STORE, 'readonly');
      const store = tx.objectStore(CRM_HISTORY_STORE);
      const index = store.index('by_workspace');
      const req = index.getAll(IDBKeyRange.only(workspaceKey));
      req.onsuccess = () => resolve((req.result as StoredCrmHistoryRecord[]) || []);
      req.onerror = () => reject(req.error || new Error('Failed to read CRM history.'));
    });
    crmHistoryMemoryFallback.set(workspaceKey, rows);
    return rows;
  } catch {
    return crmHistoryMemoryFallback.get(workspaceKey) || [];
  }
}

export async function saveCrmHistoryEventToStore(
  record: StoredCrmHistoryRecord
): Promise<void> {
  assertWritableBrowserStorage();
  const existing = crmHistoryMemoryFallback.get(record.workspaceKey) || [];
  if (!existing.some((e) => e.eventKey === record.eventKey)) {
    crmHistoryMemoryFallback.set(record.workspaceKey, [record, ...existing].slice(0, 2500));
  }
  if (!hasIndexedDb()) return;
  const db = await openDatabase();
  if (!db.objectStoreNames.contains(CRM_HISTORY_STORE)) return;
  await withStore(CRM_HISTORY_STORE, 'readwrite', (store) => store.put(record));
}

export async function clearWorkspaceCrmHistory(workspaceKey: string): Promise<void> {
  crmHistoryMemoryFallback.delete(workspaceKey);
  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(CRM_HISTORY_STORE)) return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CRM_HISTORY_STORE, 'readwrite');
      const store = tx.objectStore(CRM_HISTORY_STORE);
      const index = store.index('by_workspace');
      const req = index.getAllKeys(IDBKeyRange.only(workspaceKey));
      req.onsuccess = () => {
        for (const key of (req.result || []) as IDBValidKey[]) {
          store.delete(key);
        }
      };
      req.onerror = () => reject(req.error || new Error('Failed to clear CRM history.'));
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error('CRM history delete aborted.'));
    });
  } catch {
    // Non-fatal on explicit workspace deletion
  }
}

// ---------- Persistent Migration Recovery State & Single-Flight Lock ----------

export async function loadMigrationState(
  workspaceKey: string
): Promise<ByosMigrationState | null> {
  if (!workspaceKey) return null;
  if (!hasIndexedDb()) {
    return migrationStateMemoryFallback.get(workspaceKey) ?? null;
  }
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(MIGRATION_STATE_STORE)) {
      return migrationStateMemoryFallback.get(workspaceKey) ?? null;
    }
    const rec = await withStore<ByosMigrationState | undefined>(
      MIGRATION_STATE_STORE,
      'readonly',
      (store) => store.get(workspaceKey)
    );
    return rec ?? migrationStateMemoryFallback.get(workspaceKey) ?? null;
  } catch {
    return migrationStateMemoryFallback.get(workspaceKey) ?? null;
  }
}

export async function saveMigrationState(
  state: ByosMigrationState
): Promise<ByosMigrationState> {
  assertWritableBrowserStorage();
  if (hasIndexedDb()) {
    const db = await openDatabase();
    if (db.objectStoreNames.contains(MIGRATION_STATE_STORE)) {
      await withStore(MIGRATION_STATE_STORE, 'readwrite', (store) => store.put(state));
    }
  }
  migrationStateMemoryFallback.set(state.workspaceKey, state);
  return state;
}

export async function clearMigrationState(workspaceKey: string): Promise<void> {
  migrationStateMemoryFallback.delete(workspaceKey);
  inProcessMigrationLocks.delete(workspaceKey);
  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    if (db.objectStoreNames.contains(MIGRATION_STATE_STORE)) {
      await withStore(MIGRATION_STATE_STORE, 'readwrite', (store) => store.delete(workspaceKey));
    }
  } catch {
    // Non-fatal
  }
}

export async function acquireMigrationLock(
  workspaceKey: string,
  ownerId: string,
  ttlMs = 120_000
): Promise<boolean> {
  const nowMs = Date.now();
  const memLock = inProcessMigrationLocks.get(workspaceKey);
  if (memLock && memLock.expiresAtMs > nowMs && memLock.ownerId !== ownerId) {
    return false;
  }
  const existing = await loadMigrationState(workspaceKey);
  if (
    existing?.lockOwnerId &&
    existing.lockOwnerId !== ownerId &&
    existing.lockExpiresAt &&
    Date.parse(existing.lockExpiresAt) > nowMs
  ) {
    return false;
  }
  const expiresAtIso = new Date(nowMs + ttlMs).toISOString();
  inProcessMigrationLocks.set(workspaceKey, { ownerId, expiresAtMs: nowMs + ttlMs });
  if (existing) {
    await saveMigrationState({
      ...existing,
      lockOwnerId: ownerId,
      lockExpiresAt: expiresAtIso,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }
  return true;
}

export async function releaseMigrationLock(
  workspaceKey: string,
  ownerId: string
): Promise<void> {
  const memLock = inProcessMigrationLocks.get(workspaceKey);
  if (memLock && memLock.ownerId === ownerId) {
    inProcessMigrationLocks.delete(workspaceKey);
  }
  const existing = await loadMigrationState(workspaceKey);
  if (existing && existing.lockOwnerId === ownerId) {
    await saveMigrationState({
      ...existing,
      lockOwnerId: null,
      lockExpiresAt: null,
      updatedAt: new Date().toISOString(),
    });
  }
}

export async function clearWorkspaceIndexedDbData(workspaceKey: string): Promise<void> {
  await clearCachedWorkspace(workspaceKey);
  await clearWorkspaceSyncOperations(workspaceKey);
  await clearWorkspaceConflicts(workspaceKey);
  await clearWorkspaceCrmHistory(workspaceKey);
  await clearMigrationState(workspaceKey);
  await clearLocalDirectoryHandle(workspaceKey);
  await evictRebuildableCaches(workspaceKey);
  await clearWorkspaceAttachmentOrphans(workspaceKey);
  await clearPreviewBlobCache(workspaceKey);
  clearVaultMemoryCache(workspaceKey);
  const vaultFiles = await listVaultFiles(workspaceKey);
  for (const file of vaultFiles) {
    if (file.workspaceKey === workspaceKey) {
      await deleteVaultFile(file.id);
    }
  }
}

// ---------- Persistent Local Directory Handles (File System Access API) ----------

export async function saveLocalDirectoryHandle(
  workspaceKey: string,
  handle: FileSystemDirectoryHandle
): Promise<void> {
  if (!workspaceKey || !handle) return;
  localHandlesMemoryFallback.set(workspaceKey, handle);
  if (!hasIndexedDb()) return;
  try {
    await withStore(LOCAL_HANDLES_STORE, 'readwrite', (store) =>
      store.put({ workspaceKey, handle, savedAt: new Date().toISOString() })
    );
  } catch (err) {
    notifyQuotaError(err);
  }
}

export async function loadLocalDirectoryHandle(
  workspaceKey: string
): Promise<FileSystemDirectoryHandle | null> {
  if (!workspaceKey) return null;
  const mem = localHandlesMemoryFallback.get(workspaceKey);
  if (mem) return mem;
  if (!hasIndexedDb()) return null;
  try {
    const rec = await withStore<{ workspaceKey: string; handle?: FileSystemDirectoryHandle } | undefined>(
      LOCAL_HANDLES_STORE,
      'readonly',
      (store) => store.get(workspaceKey)
    );
    if (rec?.handle) {
      localHandlesMemoryFallback.set(workspaceKey, rec.handle);
      return rec.handle;
    }
    return null;
  } catch {
    return null;
  }
}

export async function clearLocalDirectoryHandle(workspaceKey: string): Promise<void> {
  localHandlesMemoryFallback.delete(workspaceKey);
  if (!hasIndexedDb()) return;
  try {
    await withStore(LOCAL_HANDLES_STORE, 'readwrite', (store) => store.delete(workspaceKey));
  } catch {
    // Non-fatal
  }
}

// ---------- Rebuildable Partition Cache ----------

export async function savePartitionCacheEntry(
  workspaceKey: string,
  relativePath: string,
  content: string,
  versionToken?: string
): Promise<void> {
  const entry: PartitionCacheEntry = {
    cacheKey: `${workspaceKey}::${relativePath}`,
    workspaceKey,
    relativePath,
    content,
    versionToken,
    cachedAt: new Date().toISOString(),
  };
  partitionCacheMemoryFallback.set(entry.cacheKey, entry);
  if (!hasIndexedDb()) return;
  try {
    await withStore(PARTITION_CACHE_STORE, 'readwrite', (store) => store.put(entry));
  } catch (err) {
    notifyQuotaError(err);
  }
}

export async function loadPartitionCacheEntry(
  workspaceKey: string,
  relativePath: string
): Promise<PartitionCacheEntry | null> {
  const cacheKey = `${workspaceKey}::${relativePath}`;
  const mem = partitionCacheMemoryFallback.get(cacheKey);
  if (mem) return mem;
  if (!hasIndexedDb()) return null;
  try {
    const rec = await withStore<PartitionCacheEntry | undefined>(
      PARTITION_CACHE_STORE,
      'readonly',
      (store) => store.get(cacheKey)
    );
    if (rec) {
      partitionCacheMemoryFallback.set(cacheKey, rec);
      return rec;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------- Dependency-Ordered Idempotent Sync Queue & Backoff Helpers ----------

const ENTITY_DEPENDENCY_RANK: Record<SyncQueueOperation['entityType'], number> = {
  workspace: 0,
  teamSettings: 0,
  customRoles: 1,
  outboundWebhooks: 1,
  teamMember: 1,
  company: 1,
  contact: 2,
  campaign: 3,
  automation: 3,
  bookingLink: 3,
  deal: 4,
  quote: 5,
  activity: 6,
  teamActivity: 7,
  teamNotifications: 7,
  crmHistory: 7,
  auditLog: 7,
  trash: 8,
  snapshot: 9,
};

export function computeSyncRetryDelayMs(
  retryCount: number,
  baseDelayMs = 1500,
  maxDelayMs = 60_000,
  randomFn: () => number = Math.random
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, retryCount)));
  const jitter = Math.floor(exp * 0.25 * randomFn());
  return Math.min(maxDelayMs, exp + jitter);
}

export async function enqueueIdempotentSyncOperation(
  input: Omit<SyncQueueOperation, 'id' | 'createdAt' | 'retryCount' | 'status'> & {
    idempotencyKey?: string;
  }
): Promise<SyncQueueOperation> {
  const deterministicId =
    input.idempotencyKey ||
    `idem:${input.workspaceKey}:${input.entityType}:${input.recordId || 'global'}:${input.operation}`;
  return enqueueSyncOperation({
    ...input,
    id: deterministicId,
  });
}

export async function getDependencyOrderedSyncOperations(
  workspaceKey: string
): Promise<SyncQueueOperation[]> {
  const ops = await getPendingSyncOperations(workspaceKey);
  return ops.sort((a, b) => {
    const rankDiff =
      (ENTITY_DEPENDENCY_RANK[a.entityType] ?? 99) -
      (ENTITY_DEPENDENCY_RANK[b.entityType] ?? 99);
    if (rankDiff !== 0) return rankDiff;
    const seqA = typeof a.sequence === 'number' ? a.sequence : Number.MAX_SAFE_INTEGER;
    const seqB = typeof b.sequence === 'number' ? b.sequence : Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;
    return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  });
}

export async function recordSyncOperationFailure(
  id: string,
  errorMessage: string,
  options: { maxRetries?: number; nowMs?: number } = {}
): Promise<SyncQueueOperation | null> {
  const maxRetries = options.maxRetries ?? 8;
  const nowMs = options.nowMs ?? Date.now();
  let op = syncQueueMemoryFallback.get(id) ?? null;
  if (!op && hasIndexedDb()) {
    try {
      op =
        (await withStore<SyncQueueOperation | undefined>(SYNC_QUEUE_STORE, 'readonly', (store) =>
          store.get(id)
        )) ?? null;
    } catch {
      op = null;
    }
  }
  if (!op) return null;
  const nextRetry = op.retryCount + 1;
  const exhausted = nextRetry >= maxRetries;
  const delay = computeSyncRetryDelayMs(nextRetry - 1);
  const updated: SyncQueueOperation = {
    ...op,
    retryCount: nextRetry,
    status: exhausted ? 'failed' : 'pending',
    lastError: errorMessage,
    nextAttemptAt: exhausted ? undefined : new Date(nowMs + delay).toISOString(),
  };
  return updateSyncOperation(updated);
}

// ---------- Durable Attachment Orphan Recovery Journal (Minimal Metadata Only, Zero Binary/Tokens) ----------

export async function saveAttachmentOrphanRecovery(
  record: AttachmentOrphanRecoveryRecord
): Promise<AttachmentOrphanRecoveryRecord> {
  assertWritableBrowserStorage();
  await checkBrowserStorageCapacity();
  const sanitized: AttachmentOrphanRecoveryRecord = {
    attachmentId: record.attachmentId,
    workspaceKey: record.workspaceKey,
    provider: record.provider,
    externalId: record.externalId,
    relativePath: record.relativePath,
    name: record.name,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    linkedEntityType: record.linkedEntityType,
    linkedEntityId: record.linkedEntityId,
    linkedEntityName: record.linkedEntityName,
    uploadedByUid: record.uploadedByUid,
    uploadedByName: record.uploadedByName,
    uploadedAt: record.uploadedAt,
    reason: record.reason,
    createdAt: record.createdAt || new Date().toISOString(),
  };
  if (hasIndexedDb()) {
    await withStore(ATTACHMENT_ORPHAN_STORE, 'readwrite', (store) => store.put(sanitized));
  }
  orphanRecoveryMemoryFallback.set(sanitized.attachmentId, sanitized);
  return sanitized;
}

export async function listAttachmentOrphanRecoveries(
  workspaceKey: string
): Promise<AttachmentOrphanRecoveryRecord[]> {
  const sortOrphans = (items: AttachmentOrphanRecoveryRecord[]) =>
    items
      .filter((item) => item.workspaceKey === workspaceKey)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  if (!hasIndexedDb()) {
    return sortOrphans(Array.from(orphanRecoveryMemoryFallback.values()));
  }
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(ATTACHMENT_ORPHAN_STORE)) {
      return sortOrphans(Array.from(orphanRecoveryMemoryFallback.values()));
    }
    const rows = await new Promise<AttachmentOrphanRecoveryRecord[]>((resolve, reject) => {
      const tx = db.transaction(ATTACHMENT_ORPHAN_STORE, 'readonly');
      const store = tx.objectStore(ATTACHMENT_ORPHAN_STORE);
      const index = store.index('by_workspace');
      const req = index.getAll(IDBKeyRange.only(workspaceKey));
      req.onsuccess = () => resolve((req.result as AttachmentOrphanRecoveryRecord[]) || []);
      req.onerror = () => reject(req.error || new Error('Failed to load attachment recovery entries.'));
    });
    return sortOrphans(rows);
  } catch {
    return sortOrphans(Array.from(orphanRecoveryMemoryFallback.values()));
  }
}

export async function deleteAttachmentOrphanRecovery(attachmentId: string): Promise<void> {
  orphanRecoveryMemoryFallback.delete(attachmentId);
  if (!hasIndexedDb()) return;
  try {
    await withStore(ATTACHMENT_ORPHAN_STORE, 'readwrite', (store) => store.delete(attachmentId));
  } catch {
    // Already cleared in memory
  }
}

export async function clearWorkspaceAttachmentOrphans(workspaceKey: string): Promise<void> {
  const items = await listAttachmentOrphanRecoveries(workspaceKey);
  for (const item of items) {
    await deleteAttachmentOrphanRecovery(item.attachmentId);
  }
}

// ---------- Bounded, TTL-Scoped Temporary Attachment Preview Cache (Never Permanent Storage) ----------

export async function savePreviewBlobCache(params: {
  workspaceKey: string;
  attachmentId: string;
  blob: Blob;
  mimeType: string;
  nowMs?: number;
  ttlMs?: number;
}): Promise<void> {
  const sizeBytes = params.blob.size;
  if (!params.workspaceKey || !params.attachmentId) return;
  if (sizeBytes <= 0 || sizeBytes > MAX_SINGLE_PREVIEW_CACHE_BYTES) return;

  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? PREVIEW_CACHE_TTL_MS;
  const cacheKey = `${params.workspaceKey}::${params.attachmentId}`;
  const data = await params.blob.arrayBuffer();

  for (const [k, existing] of previewBlobCacheMemoryFallback.entries()) {
    if (existing.expiresAtMs <= nowMs) {
      previewBlobCacheMemoryFallback.delete(k);
    }
  }
  let memBytes = 0;
  for (const existing of previewBlobCacheMemoryFallback.values()) {
    memBytes += existing.sizeBytes;
  }
  for (const [k, existing] of previewBlobCacheMemoryFallback.entries()) {
    if (memBytes + sizeBytes <= MAX_PREVIEW_CACHE_TOTAL_BYTES) break;
    previewBlobCacheMemoryFallback.delete(k);
    memBytes -= existing.sizeBytes;
  }

  const entry: PreviewBlobCacheEntry = {
    cacheKey,
    workspaceKey: params.workspaceKey,
    attachmentId: params.attachmentId,
    mimeType: params.mimeType || 'application/octet-stream',
    sizeBytes,
    data,
    cachedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };
  previewBlobCacheMemoryFallback.set(cacheKey, entry);

  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(PREVIEW_CACHE_STORE)) return;
    const allEntries = await withStore<PreviewBlobCacheEntry[]>(
      PREVIEW_CACHE_STORE,
      'readonly',
      (store) => store.getAll()
    ).catch(() => [] as PreviewBlobCacheEntry[]);
    let totalBytes = 0;
    const validSorted = allEntries
      .filter((e) => {
        if (e.expiresAtMs <= nowMs || e.cacheKey === cacheKey) {
          void withStore(PREVIEW_CACHE_STORE, 'readwrite', (s) => s.delete(e.cacheKey)).catch(() => undefined);
          return false;
        }
        totalBytes += e.sizeBytes || 0;
        return true;
      })
      .sort((a, b) => a.cachedAtMs - b.cachedAtMs);

    for (const oldest of validSorted) {
      if (totalBytes + sizeBytes <= MAX_PREVIEW_CACHE_TOTAL_BYTES) break;
      await withStore(PREVIEW_CACHE_STORE, 'readwrite', (s) => s.delete(oldest.cacheKey)).catch(
        () => undefined
      );
      totalBytes -= oldest.sizeBytes || 0;
    }

    await withStore(PREVIEW_CACHE_STORE, 'readwrite', (store) => store.put(entry));
  } catch {
    // Non-fatal: preview cache is strictly ephemeral and disposable
  }
}

export async function getPreviewBlobCache(
  workspaceKey: string,
  attachmentId: string,
  nowMs = Date.now()
): Promise<Blob | null> {
  if (!workspaceKey || !attachmentId) return null;
  const cacheKey = `${workspaceKey}::${attachmentId}`;
  const mem = previewBlobCacheMemoryFallback.get(cacheKey);
  if (mem) {
    if (mem.expiresAtMs <= nowMs) {
      previewBlobCacheMemoryFallback.delete(cacheKey);
    } else {
      return new Blob([mem.data], { type: mem.mimeType });
    }
  }
  if (!hasIndexedDb()) return null;
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(PREVIEW_CACHE_STORE)) return null;
    const rec = await withStore<PreviewBlobCacheEntry | undefined>(
      PREVIEW_CACHE_STORE,
      'readonly',
      (store) => store.get(cacheKey)
    );
    if (!rec) return null;
    if (rec.expiresAtMs <= nowMs) {
      await withStore(PREVIEW_CACHE_STORE, 'readwrite', (store) => store.delete(cacheKey)).catch(
        () => undefined
      );
      return null;
    }
    return new Blob([rec.data], { type: rec.mimeType });
  } catch {
    return null;
  }
}

export async function deletePreviewBlobCache(
  workspaceKey: string,
  attachmentId: string
): Promise<void> {
  const cacheKey = `${workspaceKey}::${attachmentId}`;
  previewBlobCacheMemoryFallback.delete(cacheKey);
  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(PREVIEW_CACHE_STORE)) return;
    await withStore(PREVIEW_CACHE_STORE, 'readwrite', (store) => store.delete(cacheKey));
  } catch {
    // Non-fatal
  }
}

export async function clearPreviewBlobCache(workspaceKey?: string): Promise<void> {
  if (!workspaceKey) {
    previewBlobCacheMemoryFallback.clear();
  } else {
    for (const [k, entry] of previewBlobCacheMemoryFallback.entries()) {
      if (entry.workspaceKey === workspaceKey) {
        previewBlobCacheMemoryFallback.delete(k);
      }
    }
  }
  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(PREVIEW_CACHE_STORE)) return;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(PREVIEW_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(PREVIEW_CACHE_STORE);
      if (!workspaceKey) {
        store.clear();
      } else {
        const idx = store.index('by_workspace');
        const req = idx.getAllKeys(IDBKeyRange.only(workspaceKey));
        req.onsuccess = () => {
          for (const k of (req.result || []) as IDBValidKey[]) {
            store.delete(k);
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Non-fatal
  }
}
