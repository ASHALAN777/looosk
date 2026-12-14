import type { CrmFileLink, StorageProviderId, WorkspaceBackupSnapshot } from '../types/crm';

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
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  data: ArrayBuffer;
}

const DB_NAME = 'kestrel_crm_byos_v1';
const DB_VERSION = 2;
const STORE_NAME = 'workspaces';
const FILES_STORE_NAME = 'byos_files';

const memoryFallback = new Map<string, CachedWorkspaceRecord>();
const fileMemoryFallback = new Map<string, LocalVaultFileRecord>();

function hasIndexedDb(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'workspaceKey' });
      }
      if (!db.objectStoreNames.contains(FILES_STORE_NAME)) {
        db.createObjectStore(FILES_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB cache.'));
  });
}

export async function loadCachedWorkspace(
  workspaceKey: string
): Promise<CachedWorkspaceRecord | null> {
  if (!workspaceKey) return null;
  if (!hasIndexedDb()) {
    return memoryFallback.get(workspaceKey) ?? null;
  }
  try {
    const db = await openDatabase();
    return await new Promise<CachedWorkspaceRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(workspaceKey);
      req.onsuccess = () => {
        resolve((req.result as CachedWorkspaceRecord | undefined) ?? null);
      };
      req.onerror = () => reject(req.error || new Error('Failed to read IndexedDB record.'));
      tx.oncomplete = () => db.close();
    });
  } catch {
    return memoryFallback.get(workspaceKey) ?? null;
  }
}

export async function saveCachedWorkspace(record: CachedWorkspaceRecord): Promise<CachedWorkspaceRecord> {
  memoryFallback.set(record.workspaceKey, record);
  if (!hasIndexedDb()) {
    return record;
  }
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to save IndexedDB record.'));
      tx.oncomplete = () => db.close();
    });
  } catch {
    // Fallback map already holds latest state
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
    updatedAt: new Date().toISOString(),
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
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(workspaceKey);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to delete IndexedDB record.'));
      tx.oncomplete = () => db.close();
    });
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

export async function saveVaultFile(file: File): Promise<CrmFileLink> {
  const id = `vault_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const uploadedAt = new Date().toISOString();
  const mimeType = file.type || 'application/octet-stream';
  const buffer = await file.arrayBuffer();
  const record: LocalVaultFileRecord = {
    id,
    name: file.name,
    mimeType,
    sizeBytes: file.size || buffer.byteLength,
    uploadedAt,
    data: buffer,
  };
  fileMemoryFallback.set(id, record);

  if (hasIndexedDb()) {
    try {
      const db = await openDatabase();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(FILES_STORE_NAME, 'readwrite');
        const store = tx.objectStore(FILES_STORE_NAME);
        const req = store.put(record);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error || new Error('Failed to store file in Demo Vault.'));
        tx.oncomplete = () => db.close();
      });
    } catch {
      // Fallback map already holds file bytes for this session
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

export async function listVaultFiles(): Promise<LocalVaultFileRecord[]> {
  if (!hasIndexedDb()) {
    return Array.from(fileMemoryFallback.values());
  }
  try {
    const db = await openDatabase();
    return await new Promise<LocalVaultFileRecord[]>((resolve, reject) => {
      const tx = db.transaction(FILES_STORE_NAME, 'readonly');
      const store = tx.objectStore(FILES_STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as LocalVaultFileRecord[]) || []);
      req.onerror = () => reject(req.error || new Error('Failed to list Demo Vault files.'));
      tx.oncomplete = () => db.close();
    });
  } catch {
    return Array.from(fileMemoryFallback.values());
  }
}

export async function getVaultFileBlob(id: string): Promise<Blob | null> {
  const cached = fileMemoryFallback.get(id);
  if (cached) {
    return new Blob([cached.data], { type: cached.mimeType || 'application/octet-stream' });
  }
  if (!hasIndexedDb()) return null;
  try {
    const db = await openDatabase();
    const record = await new Promise<LocalVaultFileRecord | null>((resolve, reject) => {
      const tx = db.transaction(FILES_STORE_NAME, 'readonly');
      const store = tx.objectStore(FILES_STORE_NAME);
      const req = store.get(id);
      req.onsuccess = () => resolve((req.result as LocalVaultFileRecord | undefined) ?? null);
      req.onerror = () => reject(req.error || new Error('Failed to read Demo Vault file.'));
      tx.oncomplete = () => db.close();
    });
    if (!record) return null;
    fileMemoryFallback.set(id, record);
    return new Blob([record.data], { type: record.mimeType || 'application/octet-stream' });
  } catch {
    return null;
  }
}

export async function deleteVaultFile(id: string): Promise<void> {
  fileMemoryFallback.delete(id);
  if (!hasIndexedDb()) return;
  try {
    const db = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES_STORE_NAME, 'readwrite');
      const store = tx.objectStore(FILES_STORE_NAME);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to delete Demo Vault file.'));
      tx.oncomplete = () => db.close();
    });
  } catch {
    // Removed from fallback map
  }
}
