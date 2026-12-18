import type {
  AttachmentOrphanRecoveryRecord,
  ConflictCopyRecord,
  CrmFileLink,
  StorageProviderId,
  StorageQuotaStatus,
  SyncQueueOperation,
  WorkspaceBackupSnapshot,
} from '../types/crm';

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

const DB_NAME = 'kestrel_crm_byos_v1';
const DB_VERSION = 5;
const STORE_NAME = 'workspaces';
const FILES_STORE_NAME = 'byos_files';
const SYNC_QUEUE_STORE = 'sync_queue';
const CONFLICTS_STORE = 'conflict_copies';
const LOCAL_HANDLES_STORE = 'local_handles';
const PARTITION_CACHE_STORE = 'partition_cache';
const ATTACHMENT_ORPHAN_STORE = 'attachment_orphans';
const PREVIEW_CACHE_STORE = 'attachment_preview_cache';

const MAX_MEMORY_FILE_CACHE_BYTES = 25 * 1024 * 1024;
const MAX_CONFLICT_COPIES_PER_WORKSPACE = 10;
const MAX_PREVIEW_CACHE_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_SINGLE_PREVIEW_CACHE_BYTES = 10 * 1024 * 1024;
const PREVIEW_CACHE_TTL_MS = 15 * 60 * 1000;

export interface PartitionCacheEntry {
  cacheKey: string;
  workspaceKey: string;
  relativePath: string;
  content: string;
  versionToken?: string;
  cachedAt: string;
}

const memoryFallback = new Map<string, CachedWorkspaceRecord>();
const fileMemoryFallback = new Map<string, LocalVaultFileRecord>();
const syncQueueMemoryFallback = new Map<string, SyncQueueOperation>();
const conflictMemoryFallback = new Map<string, ConflictCopyRecord>();
const localHandlesMemoryFallback = new Map<string, FileSystemDirectoryHandle>();
const partitionCacheMemoryFallback = new Map<string, PartitionCacheEntry>();
const orphanRecoveryMemoryFallback = new Map<string, AttachmentOrphanRecoveryRecord>();
const previewBlobCacheMemoryFallback = new Map<string, PreviewBlobCacheEntry>();

type QuotaListener = (status: StorageQuotaStatus) => void;
const quotaListeners = new Set<QuotaListener>();
let lastQuotaStatus: StorageQuotaStatus = { exceeded: false };

let dbOpenPromise: Promise<IDBDatabase> | null = null;

function hasIndexedDb(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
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
            const req = store.clear();
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
          } else {
            const idx = store.index('by_workspace');
            const req = idx.getAllKeys(IDBKeyRange.only(workspaceKey));
            req.onsuccess = () => {
              const keys = (req.result || []) as IDBValidKey[];
              for (const k of keys) {
                store.delete(k);
                evicted += 1;
              }
              resolve();
            };
            req.onerror = () => resolve();
          }
        });
      }
    } catch {
      // Best-effort cache eviction only; never touches pending sync_queue or dirty workspace records
    }
  }
  return evicted;
}

function notifyQuotaError(err: unknown): void {
  const isQuota =
    (err instanceof DOMException &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22)) ||
    (err instanceof Error && /quota|storage full|exceeded/i.test(err.message));
  if (!isQuota) return;
  void evictRebuildableCaches();
  lastQuotaStatus = {
    exceeded: true,
    message:
      'Browser local storage quota was reached. Rebuildable caches were cleared safely without dropping queued sync edits.',
    occurredAt: new Date().toISOString(),
  };
  for (const listener of quotaListeners) {
    listener(lastQuotaStatus);
  }
}

export function clearStorageQuotaWarning(): void {
  lastQuotaStatus = { exceeded: false };
  for (const listener of quotaListeners) {
    listener(lastQuotaStatus);
  }
}

function resetDbPromise(): void {
  dbOpenPromise = null;
}

function openDatabase(): Promise<IDBDatabase> {
  if (dbOpenPromise) {
    return dbOpenPromise;
  }
  dbOpenPromise = new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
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
    };
    req.onblocked = () => {
      resetDbPromise();
    };
    req.onsuccess = () => {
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
      resolve(db);
    };
    req.onerror = () => {
      resetDbPromise();
      reject(req.error || new Error('Failed to open IndexedDB cache.'));
    };
  });
  return dbOpenPromise;
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  let db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error(`IndexedDB operation failed on ${storeName}.`));
      tx.onabort = () => reject(tx.error || new Error(`IndexedDB transaction aborted on ${storeName}.`));
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'InvalidStateError') {
      resetDbPromise();
      db = await openDatabase();
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = fn(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error(`IndexedDB retry failed on ${storeName}.`));
      });
    }
    notifyQuotaError(err);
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
  if (!hasIndexedDb()) {
    return memoryFallback.get(workspaceKey) ?? null;
  }
  try {
    const result = await withStore<CachedWorkspaceRecord | undefined>(
      STORE_NAME,
      'readonly',
      (store) => store.get(workspaceKey)
    );
    return result ?? null;
  } catch {
    return memoryFallback.get(workspaceKey) ?? null;
  }
}

export async function saveCachedWorkspace(
  record: CachedWorkspaceRecord
): Promise<CachedWorkspaceRecord> {
  memoryFallback.set(record.workspaceKey, record);
  if (!hasIndexedDb()) {
    return record;
  }
  try {
    await withStore(STORE_NAME, 'readwrite', (store) => store.put(record));
  } catch (err) {
    notifyQuotaError(err);
  }
  return record;
}

export async function queueLocalWorkspaceEdit(params: {
  workspaceKey: string;
  snapshot: WorkspaceBackupSnapshot;
  activeProviderId: StorageProviderId;
}): Promise<CachedWorkspaceRecord> {
  const existing = await loadCachedWorkspace(params.workspaceKey);
  const nextRevision = (existing?.localRevision ?? 0) + 1;
  const record: CachedWorkspaceRecord = {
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
  return saveCachedWorkspace(record);
}

export async function markWorkspaceSynced(params: {
  workspaceKey: string;
  syncedRevision: number;
  activeProviderId: StorageProviderId;
  remoteFileId?: string;
  remoteUpdatedAt?: string;
}): Promise<CachedWorkspaceRecord | null> {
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
  return saveCachedWorkspace(updated);
}

export async function clearCachedWorkspace(workspaceKey: string): Promise<void> {
  memoryFallback.delete(workspaceKey);
  if (!hasIndexedDb()) return;
  try {
    await withStore(STORE_NAME, 'readwrite', (store) => store.delete(workspaceKey));
  } catch {
    // Already cleared from fallback map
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
  fileMemoryFallback.set(id, record);
  pruneFileMemoryCacheIfNeeded();

  if (hasIndexedDb()) {
    try {
      await withStore(FILES_STORE_NAME, 'readwrite', (store) => store.put(record));
    } catch (err) {
      notifyQuotaError(err);
    }
  }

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
    // Removed from fallback map
  }
}

// ---------- Persistent Sync Queue ----------

export async function enqueueSyncOperation(
  input: Omit<SyncQueueOperation, 'id' | 'createdAt' | 'retryCount' | 'status'> & {
    id?: string;
    createdAt?: string;
    retryCount?: number;
    status?: SyncQueueOperation['status'];
  }
): Promise<SyncQueueOperation> {
  const op: SyncQueueOperation = {
    id: input.id || `sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    workspaceKey: input.workspaceKey,
    entityType: input.entityType,
    operation: input.operation,
    recordId: input.recordId,
    payload: input.payload,
    createdAt: input.createdAt || new Date().toISOString(),
    retryCount: input.retryCount ?? 0,
    status: input.status || 'pending',
    lastError: input.lastError,
    nextAttemptAt: input.nextAttemptAt,
  };
  syncQueueMemoryFallback.set(op.id, op);
  if (hasIndexedDb()) {
    try {
      await withStore(SYNC_QUEUE_STORE, 'readwrite', (store) => store.put(op));
    } catch (err) {
      notifyQuotaError(err);
    }
  }
  return op;
}

export async function getPendingSyncOperations(
  workspaceKey: string
): Promise<SyncQueueOperation[]> {
  const sortOps = (ops: SyncQueueOperation[]) =>
    ops
      .filter((op) => op.workspaceKey === workspaceKey)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  if (!hasIndexedDb()) {
    return sortOps(Array.from(syncQueueMemoryFallback.values()));
  }
  try {
    const db = await openDatabase();
    const ops = await new Promise<SyncQueueOperation[]>((resolve, reject) => {
      const tx = db.transaction(SYNC_QUEUE_STORE, 'readonly');
      const store = tx.objectStore(SYNC_QUEUE_STORE);
      const index = store.index('by_workspace');
      const req = index.getAll(IDBKeyRange.only(workspaceKey));
      req.onsuccess = () => resolve((req.result as SyncQueueOperation[]) || []);
      req.onerror = () => reject(req.error || new Error('Failed to read sync queue.'));
    });
    return sortOps(ops);
  } catch {
    return sortOps(Array.from(syncQueueMemoryFallback.values()));
  }
}

export async function updateSyncOperation(op: SyncQueueOperation): Promise<SyncQueueOperation> {
  syncQueueMemoryFallback.set(op.id, op);
  if (hasIndexedDb()) {
    try {
      await withStore(SYNC_QUEUE_STORE, 'readwrite', (store) => store.put(op));
    } catch (err) {
      notifyQuotaError(err);
    }
  }
  return op;
}

export async function removeSyncOperation(id: string): Promise<void> {
  syncQueueMemoryFallback.delete(id);
  if (!hasIndexedDb()) return;
  try {
    await withStore(SYNC_QUEUE_STORE, 'readwrite', (store) => store.delete(id));
  } catch {
    // Removed from fallback map
  }
}

export async function clearWorkspaceSyncOperations(workspaceKey: string): Promise<void> {
  const ops = await getPendingSyncOperations(workspaceKey);
  for (const op of ops) {
    await removeSyncOperation(op.id);
  }
}

// ---------- Conflict Copy Store (Latest Wins + Non-Destructive Conflict Copy) ----------

export async function saveConflictCopy(
  input: Omit<ConflictCopyRecord, 'id' | 'savedAt'> & { id?: string; savedAt?: string }
): Promise<ConflictCopyRecord> {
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
  conflictMemoryFallback.set(record.id, record);
  if (hasIndexedDb()) {
    try {
      await withStore(CONFLICTS_STORE, 'readwrite', (store) => store.put(record));
    } catch (err) {
      notifyQuotaError(err);
    }
  }

  // Prune old conflict copies beyond MAX_CONFLICT_COPIES_PER_WORKSPACE
  const all = await listConflictCopies(record.workspaceKey);
  if (all.length > MAX_CONFLICT_COPIES_PER_WORKSPACE) {
    for (const stale of all.slice(MAX_CONFLICT_COPIES_PER_WORKSPACE)) {
      await deleteConflictCopy(stale.id);
    }
  }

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
  try {
    await withStore(CONFLICTS_STORE, 'readwrite', (store) => store.delete(id));
  } catch {
    // Removed from fallback map
  }
}

export async function clearWorkspaceConflicts(workspaceKey: string): Promise<void> {
  const items = await listConflictCopies(workspaceKey);
  for (const item of items) {
    await deleteConflictCopy(item.id);
  }
}

export async function clearWorkspaceIndexedDbData(workspaceKey: string): Promise<void> {
  await clearCachedWorkspace(workspaceKey);
  await clearWorkspaceSyncOperations(workspaceKey);
  await clearWorkspaceConflicts(workspaceKey);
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
  teamMember: 1,
  company: 1,
  contact: 2,
  campaign: 3,
  automation: 3,
  bookingLink: 3,
  deal: 4,
  quote: 5,
  activity: 6,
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
  // Explicitly strip any unexpected sensitive/binary keys — persist only minimal recovery metadata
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
  orphanRecoveryMemoryFallback.set(sanitized.attachmentId, sanitized);
  if (hasIndexedDb()) {
    try {
      await withStore(ATTACHMENT_ORPHAN_STORE, 'readwrite', (store) => store.put(sanitized));
    } catch (err) {
      notifyQuotaError(err);
    }
  }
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

  // Enforce global budget across memory cache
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
    // Prune expired / oldest entries before inserting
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
        const req = store.clear();
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
      } else {
        const idx = store.index('by_workspace');
        const req = idx.getAllKeys(IDBKeyRange.only(workspaceKey));
        req.onsuccess = () => {
          for (const k of (req.result || []) as IDBValidKey[]) {
            store.delete(k);
          }
          resolve();
        };
        req.onerror = () => resolve();
      }
    });
  } catch {
    // Non-fatal
  }
}
