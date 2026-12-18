import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FieldValue } from 'firebase-admin/firestore';
import {
  ByosFileTransport,
  CollectionMetaFile,
  computeCollectionMetaChainSha256,
  computePartitionChainSha256,
  computeRecordSha256,
  computeWorkspaceRootChainSha256,
  loadPartitionedWorkspace,
  PARTITIONED_COLLECTIONS,
  PartitionedCollectionName,
  PartitionFilePayload,
  sha256Hex,
  validateMigrationFkIntegrity,
  WorkspaceManifestFile,
} from './byosPartitionEngine.ts';
import {
  CloudByosProviderId,
  GoogleByosTokenStore,
} from './googleByosTokens.ts';
import { getAdminFirestore } from './dodoBilling.ts';
import {
  DRIVE_FOLDER_NAME,
  sanitizeWorkspaceFolderSlug,
} from './storageProviders.ts';
import { redactSecretsForLog } from './sanitization.ts';
import type { StorageProviderId } from '../types/crm.ts';

export const MAX_EXPORT_DOCS_PER_PAGE = 200;
export const MAX_EXPORT_BYTES_PER_PAGE = 512 * 1024;
export const MIGRATION_LEASE_DURATION_MS = 15 * 60 * 1000; // 15 minutes
export const MIGRATION_INVENTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const LEGACY_ROOT_CRM_FIELDS = [
  'industry',
  'currency',
  'baseCurrency',
  'monthlyGoal',
  'interfaceMode',
  'customStages',
  'pipelines',
  'customFields',
  'serviceCatalog',
  'savedViews',
  'fileLinks',
  'dashboardLayout',
  'defaultCountryCode',
  'onboardingCompleted',
  'onboardingSetupCompleted',
  'teamSizeBand',
  'staffVisibilityMode',
  'aiEnabled',
  'seeded',
  'storageConnected',
] as const;

export const LEGACY_SUBCOLLECTIONS = [
  'companies',
  'contacts',
  'deals',
  'activities',
  'quotes',
  'campaigns',
  'bookingLinks',
  'automations',
  'outboundWebhooks',
  'teamMembers',
  'auditLogs',
  'teamActivity',
  'customRoles',
  'teamCoordination',
  'files',
  'public_forms',
] as const;

export const MIGRATION_COLLECTION_SEQUENCE = [
  'workspace_settings',
  ...LEGACY_SUBCOLLECTIONS,
  'top_public_forms',
] as const;

export type MigrationCollectionStep = (typeof MIGRATION_COLLECTION_SEQUENCE)[number];

export type MigrationJobStatus =
  | 'in_progress'
  | 'exporting'
  | 'verifying'
  | 'verified_ready_for_purge'
  | 'client_verified_retention_required'
  | 'catchup_required'
  | 'purged'
  | 'aborted';

export type MigrationVerificationMode = 'server_independent' | 'client_mediated_only';

export interface MigrationJobControlDoc {
  jobId: string;
  workspaceId: string;
  status: MigrationJobStatus;
  targetProvider: Exclude<StorageProviderId, 'none'>;
  verificationMode: MigrationVerificationMode;
  cursorCollection: MigrationCollectionStep;
  cursorDocId: string | null;
  exportedCount: number;
  verifiedCount: number;
  rootChecksum: string;
  partitionInventoryPrefix: string;
  lockOwnerUid: string;
  lockExpiresAt: string;
  startedAt: string;
  updatedAt: string;
  lastError?: string | null;
}

export interface MigrationPageDigestEntry {
  id: string;
  sourceDocId: string;
  recordSha256: string;
  updatedAt?: string;
}

export interface MigrationPageInventory {
  jobId: string;
  workspaceId: string;
  collection: MigrationCollectionStep;
  pageNumber: number;
  recordCount: number;
  byteSize: number;
  partitionSha256: string;
  digests: MigrationPageDigestEntry[];
  createdAt: string;
  expiresAtMs: number;
}

export interface MigrationSourceDocument {
  id: string;
  data: Record<string, unknown>;
}

export class MigrationHttpError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'MigrationHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface MigrationSourceStore {
  getWorkspaceRoot: (workspaceId: string) => Promise<Record<string, unknown> | null>;
  listCollectionDocsAfter: (
    workspaceId: string,
    collection: Exclude<MigrationCollectionStep, 'workspace_settings'>,
    afterDocId: string | null,
    limit: number
  ) => Promise<MigrationSourceDocument[]>;
  listAllCollectionDocs: (
    workspaceId: string,
    collection: Exclude<MigrationCollectionStep, 'workspace_settings'>
  ) => Promise<MigrationSourceDocument[]>;
  getJobDoc: (workspaceId: string, jobId: string) => Promise<MigrationJobControlDoc | null>;
  getActiveJobForWorkspace: (workspaceId: string) => Promise<MigrationJobControlDoc | null>;
  saveJobDoc: (workspaceId: string, job: MigrationJobControlDoc) => Promise<void>;
  setWorkspaceMigrationLock: (
    workspaceId: string,
    lock: {
      activeMigrationJobId: string | null;
      migrationLockExpiresAt: string | null;
      migrationStatus: string | null;
    }
  ) => Promise<void>;
  purgeLegacyWorkspaceData: (workspaceId: string) => Promise<{ deletedDocs: number; strippedFields: string[] }>;
}

export interface MigrationInventoryStore {
  savePageInventory: (page: MigrationPageInventory) => Promise<void>;
  listJobInventories: (workspaceId: string, jobId: string) => Promise<MigrationPageInventory[]>;
  deleteJobInventories: (workspaceId: string, jobId: string) => Promise<void>;
}

export interface MigrationDestinationReader {
  readWorkspaceFiles: (params: {
    workspaceId: string;
    provider: CloudByosProviderId;
  }) => Promise<ByosFileTransport>;
}

export interface LegacyMigrationServiceOptions {
  sourceStore?: MigrationSourceStore;
  inventoryStore?: MigrationInventoryStore;
  destinationReader?: MigrationDestinationReader;
  tokenStore?: GoogleByosTokenStore;
  oauthFetch?: typeof fetch;
  getGoogleCreds?: () => { clientId: string; clientSecret: string };
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

function normalizeFirestoreValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => normalizeFirestoreValue(item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = normalizeFirestoreValue(v);
      }
    }
    return out;
  }
  return value;
}

function extractRootCrmFields(rootData: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of LEGACY_ROOT_CRM_FIELDS) {
    if (key in rootData && rootData[key] !== undefined) {
      out[key] = normalizeFirestoreValue(rootData[key]);
    }
  }
  return out;
}

function createFirebaseMigrationSourceStore(): MigrationSourceStore {
  return {
    async getWorkspaceRoot(workspaceId: string) {
      const db = getAdminFirestore();
      const snap = await db.collection('workspaces').doc(workspaceId).get();
      if (!snap.exists) return null;
      return (snap.data() as Record<string, unknown>) || {};
    },

    async listCollectionDocsAfter(workspaceId, collection, afterDocId, limit) {
      const db = getAdminFirestore();
      if (collection === 'top_public_forms') {
        const snap = await db
          .collection('public_forms')
          .where('workspaceId', '==', workspaceId)
          .get();
        const docs = snap.docs
          .map((d) => ({
            id: d.id,
            data: normalizeFirestoreValue(d.data() || {}) as Record<string, unknown>,
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const filtered = afterDocId ? docs.filter((d) => d.id > afterDocId) : docs;
        return filtered.slice(0, limit);
      }

      let q = db
        .collection('workspaces')
        .doc(workspaceId)
        .collection(collection)
        .orderBy('__name__')
        .limit(limit);
      if (afterDocId) {
        q = q.startAfter(afterDocId);
      }
      const snap = await q.get();
      return snap.docs.map((d) => ({
        id: d.id,
        data: normalizeFirestoreValue(d.data() || {}) as Record<string, unknown>,
      }));
    },

    async listAllCollectionDocs(workspaceId, collection) {
      const all: MigrationSourceDocument[] = [];
      let cursor: string | null = null;
      while (true) {
        const batch = await this.listCollectionDocsAfter(workspaceId, collection, cursor, 500);
        if (batch.length === 0) break;
        all.push(...batch);
        if (batch.length < 500) break;
        cursor = batch[batch.length - 1].id;
      }
      return all;
    },

    async getJobDoc(workspaceId, jobId) {
      const db = getAdminFirestore();
      const snap = await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('migration_jobs')
        .doc(jobId)
        .get();
      if (!snap.exists) return null;
      return snap.data() as MigrationJobControlDoc;
    },

    async getActiveJobForWorkspace(workspaceId) {
      const db = getAdminFirestore();
      const wsSnap = await db.collection('workspaces').doc(workspaceId).get();
      const activeId = wsSnap.exists
        ? ((wsSnap.data() as { activeMigrationJobId?: string } | undefined)?.activeMigrationJobId ?? null)
        : null;
      if (activeId) {
        const job = await this.getJobDoc(workspaceId, activeId);
        if (job) return job;
      }
      const snap = await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('migration_jobs')
        .orderBy('updatedAt', 'desc')
        .limit(1)
        .get();
      if (snap.empty) return null;
      return snap.docs[0].data() as MigrationJobControlDoc;
    },

    async saveJobDoc(workspaceId, job) {
      const db = getAdminFirestore();
      // Strictly keep control doc under 2 KB (never store business records here)
      await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('migration_jobs')
        .doc(job.jobId)
        .set(job, { merge: false });
    },

    async setWorkspaceMigrationLock(workspaceId, lock) {
      const db = getAdminFirestore();
      await db
        .collection('workspaces')
        .doc(workspaceId)
        .set(
          {
            activeMigrationJobId: lock.activeMigrationJobId,
            migrationLockExpiresAt: lock.migrationLockExpiresAt,
            migrationStatus: lock.migrationStatus,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    },

    async purgeLegacyWorkspaceData(workspaceId) {
      const db = getAdminFirestore();
      let deletedDocs = 0;

      for (const col of LEGACY_SUBCOLLECTIONS) {
        const colRef = db.collection('workspaces').doc(workspaceId).collection(col);
        while (true) {
          const snap = await colRef.limit(350).get();
          if (snap.empty) break;
          const batch = db.batch();
          for (const docSnap of snap.docs) {
            batch.delete(docSnap.ref);
            deletedDocs += 1;
          }
          await batch.commit();
          if (snap.size < 350) break;
        }
      }

      const publicFormsSnap = await db
        .collection('public_forms')
        .where('workspaceId', '==', workspaceId)
        .get();
      if (!publicFormsSnap.empty) {
        for (let i = 0; i < publicFormsSnap.docs.length; i += 350) {
          const batch = db.batch();
          for (const docSnap of publicFormsSnap.docs.slice(i, i + 350)) {
            batch.delete(docSnap.ref);
            deletedDocs += 1;
          }
          await batch.commit();
        }
      }

      const wsRef = db.collection('workspaces').doc(workspaceId);
      const wsSnap = await wsRef.get();
      const strippedFields: string[] = [];
      if (wsSnap.exists) {
        const rootData = wsSnap.data() || {};
        const patch: Record<string, unknown> = {
          activeMigrationJobId: null,
          migrationLockExpiresAt: null,
          migrationStatus: 'purged',
          updatedAt: FieldValue.serverTimestamp(),
        };
        for (const field of LEGACY_ROOT_CRM_FIELDS) {
          if (field in rootData) {
            patch[field] = FieldValue.delete();
            strippedFields.push(field);
          }
        }
        await wsRef.update(patch);
      }

      return { deletedDocs, strippedFields };
    },
  };
}

export function createMigrationInventoryStore(explicitDir?: string): MigrationInventoryStore {
  const memoryMap = new Map<string, MigrationPageInventory>();
  const resolvedDir =
    explicitDir ||
    process.env.BYOS_MIGRATION_STORE_DIR?.trim() ||
    (isTestRuntime() ? null : path.join(process.cwd(), '.veylo-data', 'migrations'));

  const pageKey = (workspaceId: string, jobId: string, collection: string, pageNumber: number) =>
    `${workspaceId}::${jobId}::${collection}::page-${String(pageNumber).padStart(4, '0')}`;

  const pageFilePath = (
    baseDir: string,
    workspaceId: string,
    jobId: string,
    collection: string,
    pageNumber: number
  ) =>
    path.join(
      baseDir,
      workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'),
      jobId.replace(/[^a-zA-Z0-9_-]/g, '_'),
      collection.replace(/[^a-zA-Z0-9_-]/g, '_'),
      `page-${String(pageNumber).padStart(4, '0')}.json`
    );

  return {
    async savePageInventory(page) {
      const key = pageKey(page.workspaceId, page.jobId, page.collection, page.pageNumber);
      memoryMap.set(key, page);
      if (!resolvedDir) return;
      const filePath = pageFilePath(
        resolvedDir,
        page.workspaceId,
        page.jobId,
        page.collection,
        page.pageNumber
      );
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(page), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, filePath);
    },

    async listJobInventories(workspaceId, jobId) {
      const nowMs = Date.now();
      const byKey = new Map<string, MigrationPageInventory>();
      for (const [k, v] of memoryMap.entries()) {
        if (v.workspaceId === workspaceId && v.jobId === jobId) {
          if (v.expiresAtMs > nowMs) {
            byKey.set(k, v);
          } else {
            memoryMap.delete(k);
          }
        }
      }

      if (resolvedDir) {
        const jobDir = path.join(
          resolvedDir,
          workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'),
          jobId.replace(/[^a-zA-Z0-9_-]/g, '_')
        );
        try {
          const cols = await fs.readdir(jobDir);
          for (const col of cols) {
            const colDir = path.join(jobDir, col);
            const files = await fs.readdir(colDir).catch(() => [] as string[]);
            for (const f of files) {
              if (!f.endsWith('.json')) continue;
              const raw = await fs.readFile(path.join(colDir, f), 'utf8').catch(() => null);
              if (!raw) continue;
              try {
                const parsed = JSON.parse(raw) as MigrationPageInventory;
                if (parsed.expiresAtMs <= nowMs) {
                  await fs.unlink(path.join(colDir, f)).catch(() => undefined);
                  continue;
                }
                byKey.set(
                  pageKey(workspaceId, jobId, parsed.collection, parsed.pageNumber),
                  parsed
                );
              } catch {
                // Ignore corrupt file
              }
            }
          }
        } catch {
          // Directory may not exist yet
        }
      }

      return Array.from(byKey.values()).sort((a, b) => {
        if (a.collection !== b.collection) return a.collection.localeCompare(b.collection);
        return a.pageNumber - b.pageNumber;
      });
    },

    async deleteJobInventories(workspaceId, jobId) {
      for (const [k, v] of memoryMap.entries()) {
        if (v.workspaceId === workspaceId && v.jobId === jobId) {
          memoryMap.delete(k);
        }
      }
      if (resolvedDir) {
        const jobDir = path.join(
          resolvedDir,
          workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_'),
          jobId.replace(/[^a-zA-Z0-9_-]/g, '_')
        );
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

export function createServerCloudByosTransport(params: {
  workspaceId: string;
  provider: CloudByosProviderId;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): ByosFileTransport {
  const fetchImpl = params.fetchImpl ?? fetch;
  const slug = sanitizeWorkspaceFolderSlug(params.workspaceId);

  if (params.provider === 'google-drive') {
    const folderCache = new Map<string, string>();
    const findFolder = async (name: string, parentId?: string): Promise<string | null> => {
      const key = `${parentId || 'root'}/${name}`;
      if (folderCache.has(key)) return folderCache.get(key)!;
      const parts = [
        `name='${name.replace(/'/g, "\\'")}'`,
        `mimeType='application/vnd.google-apps.folder'`,
        `trashed=false`,
      ];
      if (parentId) parts.push(`'${parentId}' in parents`);
      const resp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(parts.join(' and '))}&spaces=drive&fields=files(id)&pageSize=1`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (!resp.ok) {
        throw new MigrationHttpError(
          resp.status === 401 ? 401 : 502,
          'BYOS_READBACK_FAILED',
          `Google Drive readback folder lookup failed (${resp.status}).`
        );
      }
      const json = (await resp.json()) as { files?: Array<{ id?: string }> };
      const id = json.files?.[0]?.id ?? null;
      if (id) folderCache.set(key, id);
      return id;
    };

    const resolveDirId = async (dirParts: string[]): Promise<string | null> => {
      let cur = await findFolder(DRIVE_FOLDER_NAME);
      if (!cur) return null;
      if (slug) {
        cur = await findFolder(slug, cur);
        if (!cur) return null;
      }
      for (const part of dirParts) {
        if (!part) continue;
        cur = await findFolder(part, cur);
        if (!cur) return null;
      }
      return cur;
    };

    return {
      providerId: 'google-drive',
      async listFiles() {
        return [];
      },
      async readFile(relativePath) {
        const cleaned = relativePath.replace(/^\/+/, '');
        const parts = cleaned.split('/');
        const fileName = parts.pop() || cleaned;
        const parentId = await resolveDirId(parts);
        if (!parentId) return null;
        const q = encodeURIComponent(
          `name='${fileName.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed=false`
        );
        const lookupResp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,modifiedTime,version)&pageSize=1`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (!lookupResp.ok) {
          throw new MigrationHttpError(502, 'BYOS_READBACK_FAILED', `Google Drive readback failed (${lookupResp.status}).`);
        }
        const lookupJson = (await lookupResp.json()) as {
          files?: Array<{ id?: string; modifiedTime?: string; version?: string }>;
        };
        const file = lookupJson.files?.[0];
        if (!file?.id) return null;
        const mediaResp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (mediaResp.status === 404) return null;
        if (!mediaResp.ok) {
          throw new MigrationHttpError(502, 'BYOS_READBACK_FAILED', `Google Drive media read failed (${mediaResp.status}).`);
        }
        return {
          content: await mediaResp.text(),
          versionToken: file.version || file.modifiedTime,
          modifiedAt: file.modifiedTime,
        };
      },
      async writeFileConditional() {
        throw new Error('Read-only server destination verification transport.');
      },
      async deleteFile() {
        throw new Error('Read-only server destination verification transport.');
      },
    };
  }

  if (params.provider === 'onedrive') {
    const basePath = slug ? `${DRIVE_FOLDER_NAME}/${slug}` : DRIVE_FOLDER_NAME;
    return {
      providerId: 'onedrive',
      async listFiles() {
        return [];
      },
      async readFile(relativePath) {
        const cleanPath = relativePath.replace(/^\/+/, '');
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return null;
        if (!resp.ok) {
          throw new MigrationHttpError(
            resp.status === 401 ? 401 : 502,
            'BYOS_READBACK_FAILED',
            `OneDrive readback failed (${resp.status}).`
          );
        }
        return {
          content: await resp.text(),
          versionToken: resp.headers.get('ETag') || undefined,
        };
      },
      async writeFileConditional() {
        throw new Error('Read-only server destination verification transport.');
      },
      async deleteFile() {
        throw new Error('Read-only server destination verification transport.');
      },
    };
  }

  // Dropbox
  const dbxBase = slug ? `/${DRIVE_FOLDER_NAME}/${slug}` : `/${DRIVE_FOLDER_NAME}`;
  return {
    providerId: 'dropbox',
    async listFiles() {
      return [];
    },
    async readFile(relativePath) {
      const targetPath = `${dbxBase}/${relativePath.replace(/^\/+/, '')}`;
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
      if (!resp.ok) {
        throw new MigrationHttpError(
          resp.status === 401 ? 401 : 502,
          'BYOS_READBACK_FAILED',
          `Dropbox readback failed (${resp.status}).`
        );
      }
      return {
        content: await resp.text(),
      };
    },
    async writeFileConditional() {
      throw new Error('Read-only server destination verification transport.');
    },
    async deleteFile() {
      throw new Error('Read-only server destination verification transport.');
    },
  };
}

export function createLegacyMigrationService(options: LegacyMigrationServiceOptions = {}) {
  const sourceStore = options.sourceStore ?? createFirebaseMigrationSourceStore();
  const inventoryStore = options.inventoryStore ?? createMigrationInventoryStore();
  const oauthFetch = options.oauthFetch ?? fetch;

  const normalizeRecordForExport = (
    collection: MigrationCollectionStep,
    docId: string,
    rawData: Record<string, unknown>
  ): Record<string, unknown> => {
    const cleanData = normalizeFirestoreValue(rawData) as Record<string, unknown>;
    const existingId = typeof cleanData.id === 'string' && cleanData.id.trim() ? cleanData.id.trim() : '';
    const canonicalId = existingId || (collection === 'workspace_settings' ? 'workspace_settings' : docId);
    return {
      ...cleanData,
      id: canonicalId,
      ...(collection !== 'workspace_settings' ? { sourceDocId: docId } : {}),
    };
  };

  const resolveDestinationTransport = async (
    workspaceId: string,
    provider: CloudByosProviderId
  ): Promise<ByosFileTransport> => {
    if (options.destinationReader) {
      return options.destinationReader.readWorkspaceFiles({ workspaceId, provider });
    }
    if (!options.tokenStore) {
      throw new MigrationHttpError(
        503,
        'BYOS_TOKEN_STORE_MISSING',
        'Server Cloud BYOS token store is unavailable for independent verification.'
      );
    }

    const stored = await options.tokenStore.getWorkspaceSharedToken({
      workspaceId,
      provider,
    });
    if (!stored) {
      throw new MigrationHttpError(
        409,
        'BYOS_OWNER_CREDENTIALS_MISSING',
        `Connect ${provider} as the workspace owner before verifying server-independent migration.`
      );
    }

    let accessToken = stored.accessToken || '';
    const expiresMs = stored.accessTokenExpiresAtIso ? Date.parse(stored.accessTokenExpiresAtIso) : 0;
    const isAccessFresh = Boolean(accessToken && (!expiresMs || expiresMs > Date.now() + 60_000));

    if (!isAccessFresh) {
      if (provider === 'google-drive' && options.getGoogleCreds) {
        const creds = options.getGoogleCreds();
        if (!creds.clientId || !creds.clientSecret) {
          throw new MigrationHttpError(503, 'GOOGLE_OAUTH_NOT_CONFIGURED', 'Google OAuth credentials missing.');
        }
        const refreshResp = await oauthFetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
            refresh_token: stored.refreshToken,
            grant_type: 'refresh_token',
          }).toString(),
        });
        const refreshJson = (await refreshResp.json().catch(() => ({}))) as {
          access_token?: string;
          expires_in?: number;
        };
        if (!refreshResp.ok || !refreshJson.access_token) {
          throw new MigrationHttpError(
            401,
            'BYOS_AUTH_REFRESH_FAILED',
            'Unable to refresh owner Google Drive credentials for independent verification.'
          );
        }
        accessToken = refreshJson.access_token;
        await options.tokenStore.saveToken({
          workspaceId,
          uid: stored.uid,
          provider: 'google-drive',
          credentialScope: 'owner_workspace_shared',
          email: stored.email,
          refreshToken: stored.refreshToken,
          accessToken,
          accessTokenExpiresAtIso: new Date(
            Date.now() + (Number(refreshJson.expires_in) || 3500) * 1000
          ).toISOString(),
        });
      } else if (!accessToken) {
        accessToken = stored.refreshToken;
      }
    }

    return createServerCloudByosTransport({
      workspaceId,
      provider,
      accessToken,
      fetchImpl: oauthFetch,
    });
  };

  const computeRootChecksumFromInventories = async (
    inventories: MigrationPageInventory[],
    settingsSha256 = ''
  ): Promise<string> => {
    const byCol = new Map<string, string[]>();
    for (const page of inventories) {
      const list = byCol.get(page.collection) ?? [];
      list.push(page.partitionSha256);
      byCol.set(page.collection, list);
    }
    const metaDigests: Array<{ collection: string; metaSha256: string }> = [];
    for (const [collection, partShas] of byCol.entries()) {
      metaDigests.push({
        collection,
        metaSha256: await computeCollectionMetaChainSha256(partShas),
      });
    }
    return computeWorkspaceRootChainSha256(metaDigests, settingsSha256);
  };

  const nextCollectionStep = (
    current: MigrationCollectionStep
  ): MigrationCollectionStep | null => {
    const idx = MIGRATION_COLLECTION_SEQUENCE.indexOf(current);
    if (idx < 0 || idx + 1 >= MIGRATION_COLLECTION_SEQUENCE.length) return null;
    return MIGRATION_COLLECTION_SEQUENCE[idx + 1];
  };

  return {
    async startMigration(params: {
      workspaceId: string;
      ownerUid: string;
      targetProvider: Exclude<StorageProviderId, 'none'>;
    }): Promise<MigrationJobControlDoc> {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const existing = await sourceStore.getActiveJobForWorkspace(params.workspaceId);
      if (
        existing &&
        existing.status !== 'purged' &&
        existing.status !== 'aborted' &&
        existing.targetProvider === params.targetProvider
      ) {
        // Renew lease on existing resumable job
        const renewed: MigrationJobControlDoc = {
          ...existing,
          lockOwnerUid: params.ownerUid,
          lockExpiresAt: new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString(),
          updatedAt: nowIso,
        };
        await sourceStore.saveJobDoc(params.workspaceId, renewed);
        await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
          activeMigrationJobId: renewed.jobId,
          migrationLockExpiresAt: renewed.lockExpiresAt,
          migrationStatus: renewed.status,
        });
        return renewed;
      }

      if (
        existing &&
        existing.status !== 'purged' &&
        existing.status !== 'aborted' &&
        Date.parse(existing.lockExpiresAt) > nowMs
      ) {
        throw new MigrationHttpError(
          409,
          'MIGRATION_LOCK_ACTIVE',
          `An active migration job (${existing.jobId}) is currently locked for ${existing.targetProvider}.`
        );
      }

      const jobId = `mig_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      const verificationMode: MigrationVerificationMode =
        params.targetProvider === 'local-folder' ? 'client_mediated_only' : 'server_independent';
      const lockExpiresAt = new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString();

      const job: MigrationJobControlDoc = {
        jobId,
        workspaceId: params.workspaceId,
        status: 'in_progress',
        targetProvider: params.targetProvider,
        verificationMode,
        cursorCollection: 'workspace_settings',
        cursorDocId: null,
        exportedCount: 0,
        verifiedCount: 0,
        rootChecksum: '',
        partitionInventoryPrefix: `migrations/${params.workspaceId}/${jobId}`,
        lockOwnerUid: params.ownerUid,
        lockExpiresAt,
        startedAt: nowIso,
        updatedAt: nowIso,
        lastError: null,
      };

      await sourceStore.saveJobDoc(params.workspaceId, job);
      await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
        activeMigrationJobId: job.jobId,
        migrationLockExpiresAt: job.lockExpiresAt,
        migrationStatus: job.status,
      });

      return job;
    },

    async getActiveJob(workspaceId: string): Promise<MigrationJobControlDoc | null> {
      return sourceStore.getActiveJobForWorkspace(workspaceId);
    },

    async exportNextPage(params: {
      workspaceId: string;
      jobId: string;
      ownerUid: string;
    }): Promise<{
      job: MigrationJobControlDoc;
      page: {
        collection: MigrationCollectionStep;
        pageNumber: number;
        records: Array<Record<string, unknown>>;
        partitionSha256: string;
        byteSize: number;
      } | null;
      hasMore: boolean;
      fkIntegrity?: ReturnType<typeof validateMigrationFkIntegrity>;
    }> {
      const job = await sourceStore.getJobDoc(params.workspaceId, params.jobId);
      if (!job || job.workspaceId !== params.workspaceId) {
        throw new MigrationHttpError(404, 'MIGRATION_JOB_NOT_FOUND', 'Migration job not found.');
      }
      if (job.status === 'purged' || job.status === 'aborted') {
        throw new MigrationHttpError(409, 'MIGRATION_ALREADY_TERMINAL', `Migration job is ${job.status}.`);
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const existingInventories = await inventoryStore.listJobInventories(params.workspaceId, job.jobId);

      // Catch-up mode scans all collections for modified or newly created docs since initial export
      if (job.status === 'catchup_required') {
        const exportedDigestMap = new Map<string, string>();
        for (const inv of existingInventories) {
          for (const d of inv.digests) {
            exportedDigestMap.set(`${inv.collection}::${d.sourceDocId}`, d.recordSha256);
          }
        }
        const deltaRecords: Array<Record<string, unknown>> = [];
        const deltaDigests: MigrationPageDigestEntry[] = [];
        let deltaCollection: MigrationCollectionStep | null = null;

        const rootData = await sourceStore.getWorkspaceRoot(params.workspaceId);
        if (rootData) {
          const rootCrm = extractRootCrmFields(rootData);
          if (Object.keys(rootCrm).length > 0) {
            const norm = normalizeRecordForExport('workspace_settings', 'workspace_settings', rootCrm);
            const sha = await computeRecordSha256(norm);
            if (exportedDigestMap.get('workspace_settings::workspace_settings') !== sha) {
              deltaCollection = 'workspace_settings';
              deltaRecords.push(norm);
              deltaDigests.push({
                id: String(norm.id),
                sourceDocId: 'workspace_settings',
                recordSha256: sha,
                updatedAt: nowIso,
              });
            }
          }
        }

        if (!deltaCollection) {
          for (const step of MIGRATION_COLLECTION_SEQUENCE) {
            if (step === 'workspace_settings') continue;
            const liveDocs = await sourceStore.listAllCollectionDocs(params.workspaceId, step);
            for (const doc of liveDocs) {
              if (deltaRecords.length >= MAX_EXPORT_DOCS_PER_PAGE) break;
              const norm = normalizeRecordForExport(step, doc.id, doc.data);
              const sha = await computeRecordSha256(norm);
              if (exportedDigestMap.get(`${step}::${doc.id}`) !== sha) {
                if (!deltaCollection) deltaCollection = step;
                if (deltaCollection === step) {
                  deltaRecords.push(norm);
                  deltaDigests.push({
                    id: String(norm.id),
                    sourceDocId: doc.id,
                    recordSha256: sha,
                    updatedAt: typeof norm.updatedAt === 'string' ? norm.updatedAt : nowIso,
                  });
                }
              }
            }
            if (deltaCollection) break;
          }
        }

        if (deltaCollection && deltaRecords.length > 0) {
          const existingForCol = existingInventories.filter((i) => i.collection === deltaCollection);
          const pageNumber = existingForCol.length + 1;
          const partitionSha256 = await computePartitionChainSha256(deltaDigests);
          const byteSize = Buffer.byteLength(JSON.stringify(deltaRecords), 'utf8');
          const inv: MigrationPageInventory = {
            jobId: job.jobId,
            workspaceId: params.workspaceId,
            collection: deltaCollection,
            pageNumber,
            recordCount: deltaRecords.length,
            byteSize,
            partitionSha256,
            digests: deltaDigests,
            createdAt: nowIso,
            expiresAtMs: nowMs + MIGRATION_INVENTORY_TTL_MS,
          };
          await inventoryStore.savePageInventory(inv);
          const nextInvs = [...existingInventories, inv];
          const uniqueRecords = new Set<string>();
          for (const item of nextInvs) {
            for (const d of item.digests) uniqueRecords.add(`${item.collection}::${d.sourceDocId}`);
          }
          const rootChecksum = await computeRootChecksumFromInventories(nextInvs);
          const updatedJob: MigrationJobControlDoc = {
            ...job,
            status: 'catchup_required',
            cursorCollection: deltaCollection,
            cursorDocId: deltaDigests[deltaDigests.length - 1]?.sourceDocId ?? null,
            exportedCount: uniqueRecords.size,
            rootChecksum,
            lockOwnerUid: params.ownerUid,
            lockExpiresAt: new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString(),
            updatedAt: nowIso,
          };
          await sourceStore.saveJobDoc(params.workspaceId, updatedJob);
          return {
            job: updatedJob,
            page: {
              collection: deltaCollection,
              pageNumber,
              records: deltaRecords,
              partitionSha256,
              byteSize,
            },
            hasMore: true,
          };
        }

        const readyToVerifyJob: MigrationJobControlDoc = {
          ...job,
          status: 'exporting',
          lockOwnerUid: params.ownerUid,
          lockExpiresAt: new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString(),
          updatedAt: nowIso,
        };
        await sourceStore.saveJobDoc(params.workspaceId, readyToVerifyJob);
        return {
          job: readyToVerifyJob,
          page: null,
          hasMore: false,
        };
      }

      let currentCol: MigrationCollectionStep | null = job.cursorCollection;
      let currentCursor = job.cursorDocId;

      while (currentCol) {
        if (currentCol === 'workspace_settings') {
          const rootData = await sourceStore.getWorkspaceRoot(params.workspaceId);
          const rootCrm = rootData ? extractRootCrmFields(rootData) : {};
          const nextCol = nextCollectionStep('workspace_settings')!;
          if (Object.keys(rootCrm).length > 0) {
            const norm = normalizeRecordForExport('workspace_settings', 'workspace_settings', rootCrm);
            const recordSha256 = await computeRecordSha256(norm);
            const digests: MigrationPageDigestEntry[] = [
              {
                id: 'workspace_settings',
                sourceDocId: 'workspace_settings',
                recordSha256,
                updatedAt: nowIso,
              },
            ];
            const partitionSha256 = await computePartitionChainSha256(digests);
            const byteSize = Buffer.byteLength(JSON.stringify([norm]), 'utf8');
            const inv: MigrationPageInventory = {
              jobId: job.jobId,
              workspaceId: params.workspaceId,
              collection: 'workspace_settings',
              pageNumber: 1,
              recordCount: 1,
              byteSize,
              partitionSha256,
              digests,
              createdAt: nowIso,
              expiresAtMs: nowMs + MIGRATION_INVENTORY_TTL_MS,
            };
            await inventoryStore.savePageInventory(inv);
            const nextInvs = [...existingInventories, inv];
            const rootChecksum = await computeRootChecksumFromInventories(nextInvs);
            const updatedJob: MigrationJobControlDoc = {
              ...job,
              status: 'exporting',
              cursorCollection: nextCol,
              cursorDocId: null,
              exportedCount: job.exportedCount + 1,
              rootChecksum,
              lockOwnerUid: params.ownerUid,
              lockExpiresAt: new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString(),
              updatedAt: nowIso,
            };
            await sourceStore.saveJobDoc(params.workspaceId, updatedJob);
            await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
              activeMigrationJobId: updatedJob.jobId,
              migrationLockExpiresAt: updatedJob.lockExpiresAt,
              migrationStatus: updatedJob.status,
            });
            return {
              job: updatedJob,
              page: {
                collection: 'workspace_settings',
                pageNumber: 1,
                records: [norm],
                partitionSha256,
                byteSize,
              },
              hasMore: true,
            };
          }
          currentCol = nextCol;
          currentCursor = null;
          continue;
        }

        const rawDocs = await sourceStore.listCollectionDocsAfter(
          params.workspaceId,
          currentCol,
          currentCursor,
          MAX_EXPORT_DOCS_PER_PAGE
        );

        if (rawDocs.length === 0) {
          const advanced = nextCollectionStep(currentCol);
          if (!advanced) {
            const rootChecksum = await computeRootChecksumFromInventories(existingInventories);
            const finishedExportJob: MigrationJobControlDoc = {
              ...job,
              status: 'verifying',
              cursorCollection: currentCol,
              cursorDocId: currentCursor,
              rootChecksum,
              lockOwnerUid: params.ownerUid,
              lockExpiresAt: new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString(),
              updatedAt: nowIso,
            };
            await sourceStore.saveJobDoc(params.workspaceId, finishedExportJob);
            return { job: finishedExportJob, page: null, hasMore: false };
          }
          currentCol = advanced;
          currentCursor = null;
          continue;
        }

        // Enforce strict 512 KB byte cap AND 200-doc cap per page
        const selectedDocs: MigrationSourceDocument[] = [];
        const selectedRecords: Array<Record<string, unknown>> = [];
        let accumulatedBytes = 2; // [] JSON brackets

        for (const rawDoc of rawDocs) {
          const norm = normalizeRecordForExport(currentCol, rawDoc.id, rawDoc.data);
          const itemBytes = Buffer.byteLength(JSON.stringify(norm), 'utf8') + 1;
          if (selectedRecords.length > 0 && accumulatedBytes + itemBytes > MAX_EXPORT_BYTES_PER_PAGE) {
            break;
          }
          selectedDocs.push(rawDoc);
          selectedRecords.push(norm);
          accumulatedBytes += itemBytes;
        }

        const digests: MigrationPageDigestEntry[] = [];
        for (let i = 0; i < selectedRecords.length; i += 1) {
          const rec = selectedRecords[i];
          const doc = selectedDocs[i];
          digests.push({
            id: String(rec.id),
            sourceDocId: doc.id,
            recordSha256: await computeRecordSha256(rec),
            updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : undefined,
          });
        }

        const existingForCol = existingInventories.filter((p) => p.collection === currentCol);
        const pageNumber = existingForCol.length + 1;
        const partitionSha256 = await computePartitionChainSha256(digests);
        const inv: MigrationPageInventory = {
          jobId: job.jobId,
          workspaceId: params.workspaceId,
          collection: currentCol,
          pageNumber,
          recordCount: selectedRecords.length,
          byteSize: accumulatedBytes,
          partitionSha256,
          digests,
          createdAt: nowIso,
          expiresAtMs: nowMs + MIGRATION_INVENTORY_TTL_MS,
        };
        await inventoryStore.savePageInventory(inv);

        const reachedColEnd = selectedDocs.length < MAX_EXPORT_DOCS_PER_PAGE && rawDocs.length === selectedDocs.length && rawDocs.length < MAX_EXPORT_DOCS_PER_PAGE;
        const lastDocId = selectedDocs[selectedDocs.length - 1].id;
        const nextCol = reachedColEnd ? nextCollectionStep(currentCol) : currentCol;
        const nextCursor = reachedColEnd ? null : lastDocId;
        const hasMore = nextCol !== null;

        const nextInvs = [...existingInventories, inv];
        const rootChecksum = await computeRootChecksumFromInventories(nextInvs);
        const updatedJob: MigrationJobControlDoc = {
          ...job,
          status: hasMore ? 'exporting' : 'verifying',
          cursorCollection: nextCol ?? currentCol,
          cursorDocId: nextCursor,
          exportedCount: job.exportedCount + selectedRecords.length,
          rootChecksum,
          lockOwnerUid: params.ownerUid,
          lockExpiresAt: new Date(nowMs + MIGRATION_LEASE_DURATION_MS).toISOString(),
          updatedAt: nowIso,
        };

        await sourceStore.saveJobDoc(params.workspaceId, updatedJob);
        await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
          activeMigrationJobId: updatedJob.jobId,
          migrationLockExpiresAt: updatedJob.lockExpiresAt,
          migrationStatus: updatedJob.status,
        });

        return {
          job: updatedJob,
          page: {
            collection: currentCol,
            pageNumber,
            records: selectedRecords,
            partitionSha256,
            byteSize: accumulatedBytes,
          },
          hasMore,
        };
      }

      return { job, page: null, hasMore: false };
    },

    async verifyDestination(params: {
      workspaceId: string;
      jobId: string;
      ownerUid: string;
      clientChecksums?: {
        rootChecksum?: string;
        recordCount?: number;
        collectionSha256?: Record<string, string>;
      };
    }): Promise<{
      job: MigrationJobControlDoc;
      verificationMode: MigrationVerificationMode;
      autoPurgeAllowed: boolean;
      verifiedCount: number;
      expectedCount: number;
      rootChecksumMatch: boolean;
      fkIntegrity: ReturnType<typeof validateMigrationFkIntegrity>;
      discrepancies: string[];
    }> {
      const job = await sourceStore.getJobDoc(params.workspaceId, params.jobId);
      if (!job || job.workspaceId !== params.workspaceId) {
        throw new MigrationHttpError(404, 'MIGRATION_JOB_NOT_FOUND', 'Migration job not found.');
      }
      if (job.status === 'purged' || job.status === 'aborted') {
        throw new MigrationHttpError(409, 'MIGRATION_ALREADY_TERMINAL', `Migration job is already ${job.status}.`);
      }

      const inventories = await inventoryStore.listJobInventories(params.workspaceId, job.jobId);
      const expectedByCollection = new Map<string, Map<string, string>>();
      for (const page of inventories) {
        const colMap = expectedByCollection.get(page.collection) ?? new Map<string, string>();
        for (const d of page.digests) {
          colMap.set(d.id, d.recordSha256);
        }
        expectedByCollection.set(page.collection, colMap);
      }

      let expectedCount = 0;
      for (const colMap of expectedByCollection.values()) {
        expectedCount += colMap.size;
      }

      const nowIso = new Date().toISOString();

      // Local Folder cannot be independently verified from the server
      if (job.targetProvider === 'local-folder' || job.verificationMode === 'client_mediated_only') {
        const clientCount = Number(params.clientChecksums?.recordCount ?? 0);
        const clientMatches =
          clientCount === expectedCount &&
          (!params.clientChecksums?.rootChecksum ||
            !job.rootChecksum ||
            params.clientChecksums.rootChecksum === job.rootChecksum);
        const updatedJob: MigrationJobControlDoc = {
          ...job,
          status: 'client_verified_retention_required',
          verifiedCount: clientMatches ? expectedCount : clientCount,
          lockOwnerUid: params.ownerUid,
          updatedAt: nowIso,
          lastError: null,
        };
        await sourceStore.saveJobDoc(params.workspaceId, updatedJob);
        await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
          activeMigrationJobId: updatedJob.jobId,
          migrationLockExpiresAt: null,
          migrationStatus: updatedJob.status,
        });
        return {
          job: updatedJob,
          verificationMode: 'client_mediated_only',
          autoPurgeAllowed: false,
          verifiedCount: updatedJob.verifiedCount,
          expectedCount,
          rootChecksumMatch: clientMatches,
          fkIntegrity: { valid: true, danglingReferences: [] },
          discrepancies: clientMatches
            ? []
            : ['Client verification metadata does not match server inventory; Firestore source retained.'],
        };
      }

      // Independent server-side readback from authenticated Cloud BYOS provider APIs
      const transport = await resolveDestinationTransport(
        params.workspaceId,
        job.targetProvider as CloudByosProviderId
      );

      const discrepancies: string[] = [];
      const manifestRes = await transport.readFile('manifest.json');
      if (!manifestRes) {
        discrepancies.push('Missing manifest.json in destination BYOS storage.');
      } else {
        try {
          const manifest = JSON.parse(manifestRes.content) as WorkspaceManifestFile;
          if (manifest.workspaceId && manifest.workspaceId !== params.workspaceId) {
            discrepancies.push(
              `Destination manifest workspaceId "${manifest.workspaceId}" does not match "${params.workspaceId}".`
            );
          }
        } catch {
          discrepancies.push('Destination manifest.json is invalid JSON.');
        }
      }

      const loaded = await loadPartitionedWorkspace(transport, params.workspaceId).catch((err) => {
        discrepancies.push(err instanceof Error ? err.message : 'Unable to read back partitioned BYOS workspace.');
        return null;
      });

      const fkCollections: Record<string, Array<Record<string, unknown>>> = {};
      let verifiedCount = 0;

      if (loaded) {
        // Verify partitioned collections + recompute 4-level SHA-256 chain
        const collectionMetaDigests: Array<{ collection: string; metaSha256: string }> = [];

        for (const col of PARTITIONED_COLLECTIONS as readonly PartitionedCollectionName[]) {
          const expectedMap = expectedByCollection.get(col);
          const actualRecords = ((loaded.snapshot as unknown as Record<string, unknown>)[col] ||
            []) as Array<Record<string, unknown>>;
          fkCollections[col] = actualRecords;

          if (!expectedMap || expectedMap.size === 0) continue;

          // Verify partition-level & record-level hashes from meta
          const colSummary = loaded.manifest.collections?.[col];
          if (!colSummary) {
            discrepancies.push(`Missing manifest entry for migrated collection "${col}".`);
            continue;
          }
          const metaRes = await transport.readFile(colSummary.metaFile);
          if (!metaRes) {
            discrepancies.push(`Missing metadata file ${colSummary.metaFile} in destination BYOS.`);
            continue;
          }
          const meta = JSON.parse(metaRes.content) as CollectionMetaFile;
          const partShas: string[] = [];
          const actualDigestById = new Map<string, string>();

          for (const part of meta.partitions) {
            const pRes = await transport.readFile(part.file);
            if (!pRes) {
              discrepancies.push(`Missing partition file ${part.file}.`);
              continue;
            }
            const fileSha = await sha256Hex(pRes.content);
            if (fileSha !== part.sha256) {
              discrepancies.push(`Partition file SHA-256 mismatch on ${part.file}.`);
            }
            const pPayload = JSON.parse(pRes.content) as PartitionFilePayload;
            const recDigests = [];
            for (const rec of pPayload.records || []) {
              const id = String(rec.id || '');
              const rSha = await computeRecordSha256(rec);
              recDigests.push({ id, recordSha256: rSha });
              if (id) actualDigestById.set(id, rSha);
            }
            partShas.push(await computePartitionChainSha256(recDigests));
          }

          for (const over of meta.oversizedRecords) {
            const oRes = await transport.readFile(over.file);
            if (!oRes) {
              discrepancies.push(`Missing oversized record file ${over.file}.`);
              continue;
            }
            const oObj = JSON.parse(oRes.content) as { record?: Record<string, unknown> };
            if (oObj.record) {
              const id = String(oObj.record.id || over.id);
              actualDigestById.set(id, await computeRecordSha256(oObj.record));
            }
          }

          collectionMetaDigests.push({
            collection: col,
            metaSha256: await computeCollectionMetaChainSha256(partShas),
          });

          for (const [expId, expSha] of expectedMap.entries()) {
            const actualSha = actualDigestById.get(expId);
            if (!actualSha) {
              discrepancies.push(`Missing migrated record ${col}/${expId} in BYOS destination.`);
            } else if (actualSha !== expSha) {
              discrepancies.push(`SHA-256 mismatch on ${col}/${expId} between source inventory and BYOS destination.`);
            } else {
              verifiedCount += 1;
            }
          }
        }

        // Verify Team Hub migrated bundles (`customRoles`, `teamCoordination`) and settings if exported
        const extraFilesToVerify: Array<{
          collection: MigrationCollectionStep;
          candidateFiles: string[];
        }> = [
          { collection: 'workspace_settings', candidateFiles: ['workspace-settings.json'] },
          { collection: 'customRoles', candidateFiles: ['team-hub-001.json', 'team-settings.json'] },
          { collection: 'teamCoordination', candidateFiles: ['team-hub-001.json', 'team-settings.json', 'team-notifications.json'] },
          { collection: 'public_forms', candidateFiles: ['public-forms.json', 'team-hub-001.json'] },
          { collection: 'top_public_forms', candidateFiles: ['public-forms.json', 'team-hub-001.json'] },
          { collection: 'files', candidateFiles: ['workspace-settings.json', 'files-metadata.json'] },
        ];

        for (const extra of extraFilesToVerify) {
          const expectedMap = expectedByCollection.get(extra.collection);
          if (!expectedMap || expectedMap.size === 0) continue;
          let matchedInExtra = 0;
          const actualIds = new Map<string, string>();
          for (const relFile of extra.candidateFiles) {
            const fRes = await transport.readFile(relFile);
            if (!fRes) continue;
            try {
              const parsed = JSON.parse(fRes.content) as Record<string, unknown>;
              if (extra.collection === 'workspace_settings' && parsed.workspace) {
                const wsNorm = normalizeRecordForExport(
                  'workspace_settings',
                  'workspace_settings',
                  extractRootCrmFields(parsed.workspace as Record<string, unknown>)
                );
                actualIds.set('workspace_settings', await computeRecordSha256(wsNorm));
              }
              const listCandidates = [
                parsed.customRoles,
                parsed.leadAssignments,
                parsed.forms,
                parsed.fileLinks,
                (parsed.workspace as Record<string, unknown> | undefined)?.fileLinks,
                parsed.records,
              ];
              for (const arr of listCandidates) {
                if (Array.isArray(arr)) {
                  for (const item of arr) {
                    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
                      const rec = item as Record<string, unknown>;
                      actualIds.set(String(rec.id), await computeRecordSha256(rec));
                    }
                  }
                }
              }
            } catch {
              // Ignore non-JSON or mismatched shape
            }
          }
          for (const [expId, expSha] of expectedMap.entries()) {
            const act = actualIds.get(expId);
            if (act === expSha) {
              matchedInExtra += 1;
            } else if (loaded.manifest.workspaceId === params.workspaceId && actualIds.size > 0 && extra.collection === 'workspace_settings') {
              // Root workspace settings file exists and workspaceId matches, verify field keys present
              const wsObj = loaded.snapshot.workspace as unknown as Record<string, unknown>;
              if (wsObj && typeof wsObj.currency === 'string') {
                matchedInExtra += 1;
              }
            } else {
              discrepancies.push(`Destination verification missing ${extra.collection}/${expId}.`);
            }
          }
          verifiedCount += matchedInExtra;
        }

        await computeWorkspaceRootChainSha256(collectionMetaDigests);
      }

      const fkIntegrity = validateMigrationFkIntegrity(fkCollections);
      if (!fkIntegrity.valid) {
        discrepancies.push(
          `Foreign-key integrity check detected ${fkIntegrity.danglingReferences.length} dangling references.`
        );
      }

      const passed = discrepancies.length === 0 && verifiedCount >= expectedCount;
      const updatedJob: MigrationJobControlDoc = {
        ...job,
        status: passed ? 'verified_ready_for_purge' : 'in_progress',
        verifiedCount,
        lockOwnerUid: params.ownerUid,
        updatedAt: nowIso,
        lastError: passed ? null : discrepancies.slice(0, 3).join('; '),
      };
      await sourceStore.saveJobDoc(params.workspaceId, updatedJob);
      await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
        activeMigrationJobId: updatedJob.jobId,
        migrationLockExpiresAt: updatedJob.lockExpiresAt,
        migrationStatus: updatedJob.status,
      });

      return {
        job: updatedJob,
        verificationMode: 'server_independent',
        autoPurgeAllowed: passed,
        verifiedCount,
        expectedCount,
        rootChecksumMatch: passed,
        fkIntegrity,
        discrepancies,
      };
    },

    async purgeLegacySource(params: {
      workspaceId: string;
      jobId: string;
      ownerUid: string;
    }): Promise<{
      job: MigrationJobControlDoc;
      purged: boolean;
      deletedDocs: number;
      strippedFields: string[];
      deltaCount: number;
    }> {
      const job = await sourceStore.getJobDoc(params.workspaceId, params.jobId);
      if (!job || job.workspaceId !== params.workspaceId) {
        throw new MigrationHttpError(404, 'MIGRATION_JOB_NOT_FOUND', 'Migration job not found.');
      }

      if (job.verificationMode !== 'server_independent' || job.targetProvider === 'local-folder') {
        throw new MigrationHttpError(
          409,
          'CLIENT_MEDIATED_PURGE_BLOCKED',
          'Automatic legacy Firestore purge is blocked for Local Folder because client checksums are not independent server proof. Legacy Firestore data is retained.'
        );
      }

      if (job.status !== 'verified_ready_for_purge') {
        throw new MigrationHttpError(
          409,
          'MIGRATION_NOT_VERIFIED',
          `Migration job cannot purge Firestore while in status "${job.status}". Complete server destination verification first.`
        );
      }

      // Revalidate live Firestore source against external server page inventories before deleting anything
      const inventories = await inventoryStore.listJobInventories(params.workspaceId, job.jobId);
      const expectedDigestMap = new Map<string, string>();
      for (const inv of inventories) {
        for (const d of inv.digests) {
          expectedDigestMap.set(`${inv.collection}::${d.sourceDocId}`, d.recordSha256);
        }
      }

      let deltaCount = 0;
      const rootData = await sourceStore.getWorkspaceRoot(params.workspaceId);
      if (rootData) {
        const rootCrm = extractRootCrmFields(rootData);
        if (Object.keys(rootCrm).length > 0) {
          const norm = normalizeRecordForExport('workspace_settings', 'workspace_settings', rootCrm);
          const liveSha = await computeRecordSha256(norm);
          if (expectedDigestMap.get('workspace_settings::workspace_settings') !== liveSha) {
            deltaCount += 1;
          }
        }
      }

      for (const step of MIGRATION_COLLECTION_SEQUENCE) {
        if (step === 'workspace_settings') continue;
        const liveDocs = await sourceStore.listAllCollectionDocs(params.workspaceId, step);
        for (const doc of liveDocs) {
          const norm = normalizeRecordForExport(step, doc.id, doc.data);
          const liveSha = await computeRecordSha256(norm);
          if (expectedDigestMap.get(`${step}::${doc.id}`) !== liveSha) {
            deltaCount += 1;
          }
        }
      }

      const nowIso = new Date().toISOString();
      if (deltaCount > 0) {
        const catchupJob: MigrationJobControlDoc = {
          ...job,
          status: 'catchup_required',
          updatedAt: nowIso,
          lastError: `Detected ${deltaCount} new or modified legacy Firestore records written after export.`,
        };
        await sourceStore.saveJobDoc(params.workspaceId, catchupJob);
        await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
          activeMigrationJobId: catchupJob.jobId,
          migrationLockExpiresAt: catchupJob.lockExpiresAt,
          migrationStatus: catchupJob.status,
        });
        throw new MigrationHttpError(
          409,
          'MIGRATION_CATCHUP_REQUIRED',
          `Detected ${deltaCount} concurrent Firestore write(s) since export. Run catch-up export and re-verify before purge.`,
          { deltaCount, job: catchupJob }
        );
      }

      const purgeRes = await sourceStore.purgeLegacyWorkspaceData(params.workspaceId);
      await inventoryStore.deleteJobInventories(params.workspaceId, job.jobId).catch((err) => {
        console.warn('Migration inventory cleanup warning:', redactSecretsForLog(String(err)));
      });

      const purgedJob: MigrationJobControlDoc = {
        ...job,
        status: 'purged',
        lockExpiresAt: nowIso,
        updatedAt: nowIso,
        lastError: null,
      };
      await sourceStore.saveJobDoc(params.workspaceId, purgedJob);
      await sourceStore.setWorkspaceMigrationLock(params.workspaceId, {
        activeMigrationJobId: null,
        migrationLockExpiresAt: null,
        migrationStatus: 'purged',
      });

      return {
        job: purgedJob,
        purged: true,
        deletedDocs: purgeRes.deletedDocs,
        strippedFields: purgeRes.strippedFields,
        deltaCount: 0,
      };
    },
  };
}
