import type { CrmFileLink, StorageProviderId } from '../types/crm';
import {
  deleteDemoVaultFileInMemory,
  getDemoVaultBlob,
  saveDemoVaultFileInMemory,
} from './demoVault';
import {
  deleteVaultFile,
  getVaultFileBlob,
  listVaultFiles,
  saveVaultFile,
} from './indexedDbStore';
import { ByosFileEntry, createStorageProvider } from './storageProviders';

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function inferMimeFromName(name: string, currentMime?: string): string {
  if (currentMime && currentMime !== 'application/octet-stream') return currentMime;
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.md')) return 'text/markdown';
  return currentMime || 'application/octet-stream';
}

export function getProviderDisplayLabel(provider: CrmFileLink['provider']): string {
  switch (provider) {
    case 'google-drive':
      return 'Google Drive';
    case 'onedrive':
      return 'OneDrive';
    case 'dropbox':
      return 'Dropbox';
    case 'local-folder':
      return 'Local Folder';
    case 'demo-vault':
    default:
      return 'Sample Demo Vault';
  }
}

export function isByosProviderConnected(
  providerId: StorageProviderId,
  workspaceId?: string
): boolean {
  const provider = createStorageProvider(providerId, fetch, workspaceId);
  return provider.isConnected();
}

export async function uploadCrmFile(params: {
  file: File;
  activeProviderId: StorageProviderId;
  workspaceId?: string;
  linkedEntityType?: 'contact' | 'company' | 'deal' | 'workspace';
  linkedEntityId?: string;
  linkedEntityName?: string;
  isDemoMode?: boolean;
}): Promise<CrmFileLink> {
  const linkMeta = {
    linkedEntityType: params.linkedEntityType || ('workspace' as const),
    linkedEntityId: params.linkedEntityId,
    linkedEntityName: params.linkedEntityName,
  };

  if (params.isDemoMode) {
    const memLink = saveDemoVaultFileInMemory(params.file, linkMeta);
    return {
      ...memLink,
      mimeType: inferMimeFromName(memLink.name, memLink.mimeType),
    };
  }

  const provider = createStorageProvider(params.activeProviderId, fetch, params.workspaceId);
  if (provider.isConnected() && provider.uploadFile) {
    const entry: ByosFileEntry = await provider.uploadFile(params.file);
    return {
      id: `file_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: entry.name,
      mimeType: inferMimeFromName(entry.name, entry.mimeType || params.file.type),
      sizeBytes: entry.sizeBytes || params.file.size,
      provider: entry.provider,
      externalId: entry.id,
      uploadedAt: entry.modifiedAt || new Date().toISOString(),
      ...linkMeta,
    };
  }

  const vaultLink = await saveVaultFile(params.file, params.workspaceId);
  return {
    ...vaultLink,
    mimeType: inferMimeFromName(vaultLink.name, vaultLink.mimeType),
    ...linkMeta,
  };
}

export async function fetchCrmFileBlob(
  link: CrmFileLink,
  workspaceId?: string
): Promise<Blob> {
  if (link.provider === 'demo-vault') {
    const memBlob = getDemoVaultBlob(link.externalId);
    if (memBlob) return memBlob;
    const blob = await getVaultFileBlob(link.externalId);
    if (!blob) {
      throw new Error('This sample file is only available in the active session.');
    }
    return blob;
  }

  const provider = createStorageProvider(link.provider, fetch, workspaceId);
  if (!provider.isConnected() || !provider.downloadFileBlob) {
    throw new Error(
      `Connect ${getProviderDisplayLabel(link.provider)} in Settings to download or preview this file.`
    );
  }
  const blob = await provider.downloadFileBlob(link.externalId);
  const resolvedMime = inferMimeFromName(link.name, blob.type || link.mimeType);
  if (resolvedMime && blob.type !== resolvedMime) {
    return new Blob([blob], { type: resolvedMime });
  }
  return blob;
}

export async function deleteCrmFileRemote(
  link: CrmFileLink,
  options?: { isDemoMode?: boolean; workspaceId?: string }
): Promise<void> {
  if (link.provider === 'demo-vault') {
    deleteDemoVaultFileInMemory(link.externalId);
    if (!options?.isDemoMode) {
      await deleteVaultFile(link.externalId);
    }
    return;
  }

  const provider = createStorageProvider(link.provider, fetch, options?.workspaceId);
  if (!provider.isConnected() || !provider.deleteFile) {
    throw new Error(
      `Connect ${getProviderDisplayLabel(link.provider)} in Settings to remove the remote file.`
    );
  }
  await provider.deleteFile(link.externalId);
}

export async function syncRemoteByosFiles(params: {
  activeProviderId: StorageProviderId;
  workspaceId?: string;
  existingLinks: CrmFileLink[];
  isDemoMode?: boolean;
}): Promise<CrmFileLink[]> {
  if (params.isDemoMode) {
    return params.existingLinks;
  }

  const provider = createStorageProvider(params.activeProviderId, fetch, params.workspaceId);
  const existingByExternal = new Map<string, CrmFileLink>();
  for (const item of params.existingLinks) {
    existingByExternal.set(`${item.provider}:${item.externalId}`, item);
  }

  const merged = [...params.existingLinks];
  let changed = false;

  if (provider.isConnected() && provider.listFiles) {
    const remoteEntries = await provider.listFiles();
    for (const entry of remoteEntries) {
      const key = `${entry.provider}:${entry.id}`;
      if (!existingByExternal.has(key)) {
        merged.unshift({
          id: `file_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: entry.name,
          mimeType: inferMimeFromName(entry.name, entry.mimeType),
          sizeBytes: entry.sizeBytes,
          provider: entry.provider,
          externalId: entry.id,
          uploadedAt: entry.modifiedAt,
          linkedEntityType: 'workspace',
        });
        changed = true;
      }
    }
  } else {
    const vaultFiles = await listVaultFiles(params.workspaceId);
    for (const vf of vaultFiles) {
      const key = `demo-vault:${vf.id}`;
      if (!existingByExternal.has(key)) {
        merged.unshift({
          id: vf.id,
          name: vf.name,
          mimeType: inferMimeFromName(vf.name, vf.mimeType),
          sizeBytes: vf.sizeBytes,
          provider: 'demo-vault',
          externalId: vf.id,
          uploadedAt: vf.uploadedAt,
          linkedEntityType: 'workspace',
        });
        changed = true;
      }
    }
  }

  return changed ? merged : params.existingLinks;
}
