import {
  ByosFileTransport,
  ByosReadResult,
  ByosTransportError,
  ByosTransportFileEntry,
  ByosWriteResult,
  loadPartitionedWorkspace,
  savePartitionedWorkspace,
  utf8ByteLength,
} from './byosPartitionEngine.ts';
import {
  CloudByosProviderId,
  GoogleByosTokenStore,
} from './googleByosTokens.ts';
import {
  DRIVE_FOLDER_NAME,
  sanitizeWorkspaceFolderSlug,
} from './storageProviders.ts';
import type {
  CompanyCustomRole,
  LeadAssignmentRecord,
  MemberRevenueAttestation,
  OwnershipTransferCoordination,
  ScopedShareCoordination,
} from './teamHubService.ts';
import type {
  TeamNotificationItem,
  TeamSettingsDoc,
  WorkspaceBackupSnapshot,
} from '../types/crm.ts';

export type ByosPersistenceMode =
  | 'cloud_byos_server_brokered'
  | 'single_device_local_only'
  | 'byos_disconnected';

export interface TeamHubByosBundle {
  schemaVersion: 2;
  workspaceId: string;
  customRoles: CompanyCustomRole[];
  memberCustomRoleAssignments: Record<string, string | null>;
  leadAssignments: LeadAssignmentRecord[];
  roundRobinCursor: number;
  teamNotifications: TeamNotificationItem[];
  attestations: MemberRevenueAttestation[];
  completedShareHistory: ScopedShareCoordination[];
  completedTransferHistory: OwnershipTransferCoordination[];
  updatedAt: string;
}

export interface TeamHubByosPersistenceAdapter {
  getPersistenceMode: (workspaceId: string, storageProvider?: string) => Promise<{
    mode: ByosPersistenceMode;
    provider: CloudByosProviderId | 'local-folder' | 'none';
  }>;
  loadTeamHubBundle: (workspaceId: string) => Promise<{
    mode: ByosPersistenceMode;
    provider: CloudByosProviderId | null;
    bundle: TeamHubByosBundle | null;
    teamSettings: TeamSettingsDoc | null;
  }>;
  saveTeamHubBundle: (
    workspaceId: string,
    bundle: TeamHubByosBundle,
    teamSettings?: TeamSettingsDoc
  ) => Promise<{ saved: boolean; mode: ByosPersistenceMode; provider: CloudByosProviderId | null }>;
}

export interface ServerByosBrokerOptions {
  tokenStore: GoogleByosTokenStore;
  oauthFetch?: typeof fetch;
  getOAuthCreds?: () => {
    googleClientId?: string;
    googleClientSecret?: string;
    microsoftClientId?: string;
    microsoftClientSecret?: string;
    microsoftTenantId?: string;
    dropboxClientId?: string;
    dropboxClientSecret?: string;
  };
  transportFactory?: (workspaceId: string, provider: CloudByosProviderId) => Promise<ByosFileTransport | null>;
}

export class ByosBrokerError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ByosBrokerError';
    this.status = status;
    this.code = code;
  }
}

export function createFullServerCloudByosTransport(params: {
  workspaceId: string;
  provider: CloudByosProviderId;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): ByosFileTransport {
  const fetchImpl = params.fetchImpl ?? fetch;
  const slug = sanitizeWorkspaceFolderSlug(params.workspaceId);

  if (params.provider === 'google-drive') {
    const folderIdCache = new Map<string, string>();
    const findOrCreateFolder = async (name: string, parentId?: string): Promise<string> => {
      const key = `${parentId || 'root'}/${name}`;
      if (folderIdCache.has(key)) return folderIdCache.get(key)!;
      const parts = [
        `name='${name.replace(/'/g, "\\'")}'`,
        `mimeType='application/vnd.google-apps.folder'`,
        `trashed=false`,
      ];
      if (parentId) parts.push(`'${parentId}' in parents`);
      const listResp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(parts.join(' and '))}&spaces=drive&fields=files(id)&pageSize=1`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (listResp.status === 401) {
        throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
      }
      if (!listResp.ok) {
        throw new Error(`Google Drive folder lookup failed (${listResp.status}).`);
      }
      const listJson = (await listResp.json()) as { files?: Array<{ id?: string }> };
      if (listJson.files?.[0]?.id) {
        folderIdCache.set(key, listJson.files[0].id);
        return listJson.files[0].id;
      }
      const createResp = await fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name,
          mimeType: 'application/vnd.google-apps.folder',
          ...(parentId ? { parents: [parentId] } : {}),
        }),
      });
      if (!createResp.ok) {
        throw new Error(`Google Drive folder creation failed (${createResp.status}).`);
      }
      const created = (await createResp.json()) as { id: string };
      folderIdCache.set(key, created.id);
      return created.id;
    };

    const resolveDirId = async (dirParts: string[]): Promise<string> => {
      let cur = await findOrCreateFolder(DRIVE_FOLDER_NAME);
      if (slug) cur = await findOrCreateFolder(slug, cur);
      for (const part of dirParts) {
        if (!part) continue;
        cur = await findOrCreateFolder(part, cur);
      }
      return cur;
    };

    const parseRel = (relPath: string) => {
      const clean = relPath.replace(/^\/+/, '');
      const parts = clean.split('/');
      const fileName = parts.pop() || clean;
      return { dirParts: parts, fileName };
    };

    const lookup = async (relPath: string) => {
      const { dirParts, fileName } = parseRel(relPath);
      const parentId = await resolveDirId(dirParts);
      const q = encodeURIComponent(
        `name='${fileName.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed=false`
      );
      const resp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,modifiedTime,version,headRevisionId)&pageSize=1`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
      if (!resp.ok) throw new Error(`Google Drive file lookup failed (${resp.status}).`);
      const json = (await resp.json()) as {
        files?: Array<{ id?: string; modifiedTime?: string; version?: string; headRevisionId?: string }>;
      };
      const f = json.files?.[0];
      return {
        parentId,
        fileName,
        file: f?.id
          ? {
              id: f.id,
              modifiedTime: f.modifiedTime,
              versionToken: f.headRevisionId || f.version || f.modifiedTime,
            }
          : null,
      };
    };

    return {
      providerId: 'google-drive',
      async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
        const parts = prefix ? prefix.replace(/\/+$/, '').split('/').filter(Boolean) : [];
        const folderId = await resolveDirId(parts);
        const q = encodeURIComponent(
          `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed=false`
        );
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,size,modifiedTime,version)&pageSize=1000`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        if (!resp.ok) return [];
        const json = (await resp.json()) as {
          files?: Array<{ name?: string; size?: string; modifiedTime?: string; version?: string }>;
        };
        const pJoin = parts.length ? `${parts.join('/')}/` : '';
        return (json.files || [])
          .filter((f) => Boolean(f.name))
          .map((f) => ({
            path: `${pJoin}${f.name}`,
            sizeBytes: Number(f.size) || 0,
            modifiedAt: f.modifiedTime,
            versionToken: f.version || f.modifiedTime,
          }));
      },
      async readFile(relPath): Promise<ByosReadResult | null> {
        const { file } = await lookup(relPath);
        if (!file) return null;
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return null;
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        if (!resp.ok) throw new Error(`Google Drive media read failed (${resp.status}).`);
        return {
          content: await resp.text(),
          versionToken: resp.headers.get('ETag') || file.versionToken,
          modifiedAt: file.modifiedTime,
        };
      },
      async writeFileConditional(relPath, content, expectedVersionToken): Promise<ByosWriteResult> {
        const { parentId, fileName, file } = await lookup(relPath);
        if (expectedVersionToken === null && file) {
          throw new ByosTransportError('conflict', `File ${relPath} already exists.`);
        }
        if (
          typeof expectedVersionToken === 'string' &&
          file?.versionToken &&
          file.versionToken !== expectedVersionToken
        ) {
          throw new ByosTransportError('conflict', `File ${relPath} changed concurrently.`);
        }
        if (file) {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/json',
          };
          if (typeof expectedVersionToken === 'string') headers['If-Match'] = expectedVersionToken;
          const resp = await fetchImpl(
            `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(file.id)}?uploadType=media&fields=id,modifiedTime,version,headRevisionId`,
            { method: 'PATCH', headers, body: content }
          );
          if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
          if (!resp.ok) throw new Error(`Google Drive update failed (${resp.status}).`);
          const meta = (await resp.json()) as { modifiedTime?: string; version?: string; headRevisionId?: string };
          return { versionToken: meta.headRevisionId || meta.version || meta.modifiedTime, modifiedAt: meta.modifiedTime };
        }
        const boundary = 'veylo_srv_boundary_8x2';
        const metadata = JSON.stringify({ name: fileName, parents: [parentId], mimeType: 'application/json' });
        const multipart =
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
        const resp = await fetchImpl(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime,version,headRevisionId',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${params.accessToken}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipart,
          }
        );
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        if (!resp.ok) throw new Error(`Google Drive create failed (${resp.status}).`);
        const meta = (await resp.json()) as { modifiedTime?: string; version?: string; headRevisionId?: string };
        return { versionToken: meta.headRevisionId || meta.version || meta.modifiedTime, modifiedAt: meta.modifiedTime };
      },
      async deleteFile(relPath): Promise<void> {
        const { file } = await lookup(relPath);
        if (!file) return;
        await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
      },
    };
  }

  if (params.provider === 'onedrive') {
    const basePath = slug ? `${DRIVE_FOLDER_NAME}/${slug}` : DRIVE_FOLDER_NAME;
    return {
      providerId: 'onedrive',
      async listFiles(prefix?: string) {
        const target = prefix ? `${basePath}/${prefix.replace(/^\/+|\/+$/g, '')}` : basePath;
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${target}:/children?$top=1000`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return [];
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        if (!resp.ok) return [];
        const json = (await resp.json()) as {
          value?: Array<{ name?: string; size?: number; eTag?: string; lastModifiedDateTime?: string; folder?: unknown }>;
        };
        const pClean = prefix ? `${prefix.replace(/^\/+|\/+$/g, '')}/` : '';
        return (json.value || [])
          .filter((f) => Boolean(f.name && !f.folder))
          .map((f) => ({
            path: `${pClean}${f.name}`,
            sizeBytes: Number(f.size) || 0,
            versionToken: f.eTag,
            modifiedAt: f.lastModifiedDateTime,
          }));
      },
      async readFile(relPath) {
        const cleanPath = relPath.replace(/^\/+/, '');
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return null;
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        if (!resp.ok) throw new Error(`OneDrive read failed (${resp.status}).`);
        return {
          content: await resp.text(),
          versionToken: resp.headers.get('ETag') || undefined,
        };
      },
      async writeFileConditional(relPath, content, expectedVersionToken) {
        const cleanPath = relPath.replace(/^\/+/, '');
        const headers: Record<string, string> = {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        };
        if (typeof expectedVersionToken === 'string') headers['If-Match'] = expectedVersionToken;
        else if (expectedVersionToken === null) headers['If-None-Match'] = '*';
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
          { method: 'PUT', headers, body: content }
        );
        if (resp.status === 412) throw new ByosTransportError('conflict', 'OneDrive ETag conflict.');
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        if (!resp.ok) throw new Error(`OneDrive write failed (${resp.status}).`);
        const meta = (await resp.json()) as { eTag?: string; lastModifiedDateTime?: string };
        return { versionToken: meta.eTag, modifiedAt: meta.lastModifiedDateTime };
      },
      async deleteFile(relPath) {
        const cleanPath = relPath.replace(/^\/+/, '');
        await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
      },
    };
  }

  const dbxBase = slug ? `/${DRIVE_FOLDER_NAME}/${slug}` : `/${DRIVE_FOLDER_NAME}`;
  return {
    providerId: 'dropbox',
    async listFiles(prefix?: string) {
      const target = prefix ? `${dbxBase}/${prefix.replace(/^\/+|\/+$/g, '')}` : dbxBase;
      const resp = await fetchImpl('https://api.dropboxapi.com/2/files/list_folder', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: target, recursive: true }),
      });
      if (resp.status === 409) return [];
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      if (!resp.ok) return [];
      const json = (await resp.json()) as {
        entries?: Array<{ '.tag'?: string; path_display?: string; size?: number; rev?: string; server_modified?: string }>;
      };
      return (json.entries || [])
        .filter((e) => e['.tag'] === 'file' && e.path_display)
        .map((e) => ({
          path: String(e.path_display).replace(new RegExp(`^${dbxBase}/?`, 'i'), ''),
          sizeBytes: e.size,
          versionToken: e.rev,
          modifiedAt: e.server_modified,
        }));
    },
    async readFile(relPath) {
      const targetPath = `${dbxBase}/${relPath.replace(/^\/+/, '')}`;
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Dropbox-API-Arg': JSON.stringify({ path: targetPath }),
        },
      });
      if (resp.status === 409) {
        const body = await resp.text().catch(() => '');
        if (!body || body.includes('not_found')) return null;
      }
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      if (!resp.ok) throw new Error(`Dropbox read failed (${resp.status}).`);
      const apiResult = resp.headers.get('Dropbox-API-Result');
      let meta: { rev?: string; server_modified?: string } = {};
      if (apiResult) {
        try {
          meta = JSON.parse(apiResult) as { rev?: string; server_modified?: string };
        } catch {
          meta = {};
        }
      }
      return { content: await resp.text(), versionToken: meta.rev, modifiedAt: meta.server_modified };
    },
    async writeFileConditional(relPath, content, expectedVersionToken) {
      const targetPath = `${dbxBase}/${relPath.replace(/^\/+/, '')}`;
      const mode: unknown =
        typeof expectedVersionToken === 'string' && expectedVersionToken
          ? { '.tag': 'update', update: expectedVersionToken }
          : expectedVersionToken === null
            ? 'add'
            : 'overwrite';
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Dropbox-API-Arg': JSON.stringify({ path: targetPath, mode, mute: true }),
          'Content-Type': 'application/octet-stream',
        },
        body: content,
      });
      if (resp.status === 409) throw new ByosTransportError('conflict', 'Dropbox revision conflict.');
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      if (!resp.ok) throw new Error(`Dropbox write failed (${resp.status}).`);
      const meta = (await resp.json()) as { rev?: string; server_modified?: string };
      return { versionToken: meta.rev, modifiedAt: meta.server_modified };
    },
    async deleteFile(relPath) {
      const targetPath = `${dbxBase}/${relPath.replace(/^\/+/, '')}`;
      await fetchImpl('https://api.dropboxapi.com/2/files/delete_v2', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: targetPath }),
      });
    },
  };
}

export function filterSnapshotForCallerVisibility(
  snapshot: WorkspaceBackupSnapshot,
  caller: { uid: string; role: string; isMaster?: boolean }
): WorkspaceBackupSnapshot {
  if (caller.isMaster || caller.role === 'master_admin' || caller.role === 'company_admin') {
    return snapshot;
  }
  const staffMode = snapshot.workspace?.staffVisibilityMode || 'all';
  const sanitizeNoteFields = <T extends Record<string, unknown>>(rec: T): T => {
    const clone = { ...rec };
    if ('privateWorkspaceNotes' in clone) {
      delete clone.privateWorkspaceNotes;
    }
    if ('internalOwnerOnlyNotes' in clone) {
      delete clone.internalOwnerOnlyNotes;
    }
    return clone;
  };
  const isVisible = (rec: Record<string, unknown>): boolean => {
    if (staffMode !== 'assigned') return true;
    const owner = typeof rec.ownerId === 'string' ? rec.ownerId : '';
    const assigned = typeof rec.assignedToUid === 'string' ? rec.assignedToUid : '';
    const shared = Array.isArray(rec.sharedWithUids) ? rec.sharedWithUids : [];
    return owner === caller.uid || assigned === caller.uid || shared.includes(caller.uid);
  };
  const filterArr = <T>(arr: T[]): T[] =>
    (arr || [])
      .filter((item) => isVisible(item as unknown as Record<string, unknown>))
      .map((item) => sanitizeNoteFields(item as unknown as Record<string, unknown>) as T);

  return {
    ...snapshot,
    companies: filterArr(snapshot.companies),
    contacts: filterArr(snapshot.contacts),
    deals: filterArr(snapshot.deals),
    activities: filterArr(snapshot.activities),
    campaigns: filterArr(snapshot.campaigns),
    quotes: filterArr(snapshot.quotes),
  };
}

export function createServerByosBroker(options: ServerByosBrokerOptions) {
  const oauthFetch = options.oauthFetch ?? fetch;

  const resolveActiveCloudConnection = async (workspaceId: string): Promise<{
    provider: CloudByosProviderId;
    transport: ByosFileTransport;
  } | null> => {
    const providers: CloudByosProviderId[] = ['google-drive', 'onedrive', 'dropbox'];
    for (const provider of providers) {
      if (options.transportFactory) {
        const customTransport = await options.transportFactory(workspaceId, provider);
        if (customTransport) return { provider, transport: customTransport };
      }

      const stored = await options.tokenStore.getWorkspaceSharedToken({ workspaceId, provider });
      if (!stored) continue;

      let accessToken = stored.accessToken || '';
      const expiresMs = stored.accessTokenExpiresAtIso ? Date.parse(stored.accessTokenExpiresAtIso) : 0;
      const isFresh = Boolean(accessToken && (!expiresMs || expiresMs > Date.now() + 60_000));

      if (!isFresh) {
        const creds = options.getOAuthCreds?.() ?? {};
        if (provider === 'google-drive' && creds.googleClientId && creds.googleClientSecret) {
          const resp = await oauthFetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: creds.googleClientId,
              client_secret: creds.googleClientSecret,
              refresh_token: stored.refreshToken,
              grant_type: 'refresh_token',
            }).toString(),
          });
          const data = (await resp.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
          if (!resp.ok || !data.access_token) {
            throw new ByosBrokerError(
              401,
              'BYOS_OWNER_TOKEN_EXPIRED',
              'Workspace owner Google Drive authorization expired. Ask the workspace owner to reconnect.'
            );
          }
          accessToken = data.access_token;
          await options.tokenStore.saveToken({
            workspaceId,
            uid: stored.uid,
            provider,
            credentialScope: 'owner_workspace_shared',
            email: stored.email,
            refreshToken: stored.refreshToken,
            accessToken,
            accessTokenExpiresAtIso: new Date(
              Date.now() + (Number(data.expires_in) || 3500) * 1000
            ).toISOString(),
          });
        } else if (provider === 'onedrive' && creds.microsoftClientId && creds.microsoftClientSecret && stored.refreshToken !== stored.accessToken) {
          const tenant = creds.microsoftTenantId || 'common';
          const resp = await oauthFetch(
            `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                client_id: creds.microsoftClientId,
                client_secret: creds.microsoftClientSecret,
                refresh_token: stored.refreshToken,
                grant_type: 'refresh_token',
              }).toString(),
            }
          );
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
          };
          if (resp.ok && data.access_token) {
            accessToken = data.access_token;
            await options.tokenStore.saveToken({
              workspaceId,
              uid: stored.uid,
              provider,
              credentialScope: 'owner_workspace_shared',
              email: stored.email,
              refreshToken: data.refresh_token || stored.refreshToken,
              accessToken,
              accessTokenExpiresAtIso: new Date(
                Date.now() + (Number(data.expires_in) || 3500) * 1000
              ).toISOString(),
            });
          }
        } else if (provider === 'dropbox' && creds.dropboxClientId && creds.dropboxClientSecret && stored.refreshToken !== stored.accessToken) {
          const resp = await oauthFetch('https://api.dropboxapi.com/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: creds.dropboxClientId,
              client_secret: creds.dropboxClientSecret,
              refresh_token: stored.refreshToken,
              grant_type: 'refresh_token',
            }).toString(),
          });
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            expires_in?: number;
          };
          if (resp.ok && data.access_token) {
            accessToken = data.access_token;
            await options.tokenStore.saveToken({
              workspaceId,
              uid: stored.uid,
              provider,
              credentialScope: 'owner_workspace_shared',
              email: stored.email,
              refreshToken: stored.refreshToken,
              accessToken,
              accessTokenExpiresAtIso: new Date(
                Date.now() + (Number(data.expires_in) || 14400) * 1000
              ).toISOString(),
            });
          }
        } else if (!accessToken) {
          accessToken = stored.refreshToken;
        }
      }

      if (!accessToken) continue;
      return {
        provider,
        transport: createFullServerCloudByosTransport({
          workspaceId,
          provider,
          accessToken,
          fetchImpl: oauthFetch,
        }),
      };
    }
    return null;
  };

  const teamHubAdapter: TeamHubByosPersistenceAdapter = {
    async getPersistenceMode(workspaceId, storageProvider) {
      if (storageProvider === 'local-folder') {
        return { mode: 'single_device_local_only', provider: 'local-folder' };
      }
      const conn = await resolveActiveCloudConnection(workspaceId);
      if (!conn) {
        return { mode: 'byos_disconnected', provider: 'none' };
      }
      return { mode: 'cloud_byos_server_brokered', provider: conn.provider };
    },

    async loadTeamHubBundle(workspaceId) {
      const conn = await resolveActiveCloudConnection(workspaceId);
      if (!conn) {
        return {
          mode: 'byos_disconnected',
          provider: null,
          bundle: null,
          teamSettings: null,
        };
      }
      let bundle: TeamHubByosBundle | null = null;
      let teamSettings: TeamSettingsDoc | null = null;

      const hubRes = await conn.transport.readFile('team-hub-001.json').catch(() => null);
      if (hubRes?.content) {
        try {
          const parsed = JSON.parse(hubRes.content) as TeamHubByosBundle;
          if (parsed && (!parsed.workspaceId || parsed.workspaceId === workspaceId)) {
            bundle = parsed;
          }
        } catch {
          bundle = null;
        }
      }

      const settingsRes = await conn.transport.readFile('team-settings.json').catch(() => null);
      if (settingsRes?.content) {
        try {
          teamSettings = JSON.parse(settingsRes.content) as TeamSettingsDoc;
        } catch {
          teamSettings = null;
        }
      }

      return {
        mode: 'cloud_byos_server_brokered',
        provider: conn.provider,
        bundle,
        teamSettings,
      };
    },

    async saveTeamHubBundle(workspaceId, bundle, teamSettings) {
      const conn = await resolveActiveCloudConnection(workspaceId);
      if (!conn) {
        return { saved: false, mode: 'byos_disconnected', provider: null };
      }
      await conn.transport.writeFileConditional(
        'team-hub-001.json',
        JSON.stringify({ ...bundle, workspaceId, schemaVersion: 2 })
      );
      if (teamSettings) {
        await conn.transport.writeFileConditional('team-settings.json', JSON.stringify(teamSettings));
      }
      return {
        saved: true,
        mode: 'cloud_byos_server_brokered',
        provider: conn.provider,
      };
    },
  };

  return {
    teamHubAdapter,
    resolveActiveCloudConnection,
    async readBrokeredSnapshot(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
    }) {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected. Ask the workspace owner to connect Google Drive, OneDrive, or Dropbox.'
        );
      }
      const loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
      if (!loaded) {
        return {
          provider: conn.provider,
          snapshot: null,
          manifestVersionToken: null,
        };
      }
      return {
        provider: conn.provider,
        snapshot: filterSnapshotForCallerVisibility(loaded.snapshot, params.caller),
        manifestVersionToken: loaded.manifestVersionToken ?? null,
      };
    },
    async writeBrokeredSnapshot(params: {
      workspaceId: string;
      snapshot: WorkspaceBackupSnapshot;
      expectedManifestVersionToken?: string | null;
    }) {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected.'
        );
      }
      const serializedSize = utf8ByteLength(JSON.stringify(params.snapshot));
      if (serializedSize > 32 * 1024 * 1024) {
        throw new ByosBrokerError(413, 'SNAPSHOT_TOO_LARGE', 'Brokered snapshot exceeds 32 MB request limit.');
      }
      const saved = await savePartitionedWorkspace(conn.transport, params.snapshot, {
        workspaceId: params.workspaceId,
        expectedManifestVersionToken: params.expectedManifestVersionToken,
      });
      return {
        provider: conn.provider,
        manifest: saved.manifest,
        manifestVersionToken: saved.manifestVersionToken ?? null,
      };
    },
  };
}
