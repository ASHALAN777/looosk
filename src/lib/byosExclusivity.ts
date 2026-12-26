import fs from 'node:fs/promises';
import path from 'node:path';
import { getFirebaseAdminFirestore, resolveFirebaseAdminCredentialConfig } from './firebaseAdmin.ts';
import type { CloudByosProviderId, GoogleByosTokenStore } from './googleByosTokens.ts';

export type ActiveByosProviderId =
  | 'none'
  | CloudByosProviderId
  | 'local-folder';

export type ConnectableByosProviderId = Exclude<ActiveByosProviderId, 'none'>;

export const CLOUD_BYOS_PROVIDERS: readonly CloudByosProviderId[] = [
  'google-drive',
  'dropbox',
];

export const LEGACY_DECOMMISSIONED_BYOS_PROVIDERS = new Set<string>(['onedrive']);

export function isLegacyDecommissionedByosProvider(raw: unknown): boolean {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return LEGACY_DECOMMISSIONED_BYOS_PROVIDERS.has(val);
}

export const BYOS_PROVIDER_LABELS: Record<ConnectableByosProviderId, string> = {
  'google-drive': 'Google Drive',
  onedrive: 'Microsoft OneDrive (Legacy · Discontinued)',
  dropbox: 'Dropbox',
  'local-folder': 'Local Folder',
};

export function normalizeByosProviderId(raw: unknown): ActiveByosProviderId {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'google-drive' || val === 'onedrive' || val === 'dropbox' || val === 'local-folder') {
    return val;
  }
  return 'none';
}

export class ByosProviderDiscontinuedError extends Error {
  readonly status: number;
  readonly code: string;
  readonly provider: string;
  readonly supportedProviders: readonly ConnectableByosProviderId[];

  constructor(provider: string, message?: string) {
    super(
      message ||
        'Microsoft OneDrive is no longer supported as a BYOS storage provider. Please connect Google Drive, Dropbox, or Local Folder instead. Microsoft Sign-in, Outlook Email, and Microsoft Calendar remain supported.'
    );
    this.name = 'ByosProviderDiscontinuedError';
    this.status = 410;
    this.code = 'BYOS_PROVIDER_DISCONTINUED';
    this.provider = provider;
    this.supportedProviders = ['google-drive', 'dropbox', 'local-folder'];
  }
}

export class ByosExclusiveConflictError extends Error {
  readonly status: number;
  readonly code: string;
  readonly activeProvider: ConnectableByosProviderId;
  readonly targetProvider?: ConnectableByosProviderId;
  readonly accountEmail: string | null;

  constructor(params: {
    code?: string;
    message: string;
    activeProvider: ConnectableByosProviderId;
    targetProvider?: ConnectableByosProviderId;
    accountEmail?: string | null;
  }) {
    super(params.message);
    this.name = 'ByosExclusiveConflictError';
    this.status = 409;
    this.code = params.code || 'BYOS_PROVIDER_ALREADY_ACTIVE';
    this.activeProvider = params.activeProvider;
    this.targetProvider = params.targetProvider;
    this.accountEmail = params.accountEmail ?? null;
  }
}

export interface WorkspaceByosStatusSnapshot {
  workspaceId: string;
  activeProvider: ActiveByosProviderId;
  accountEmail: string | null;
  deviceLabel: string | null;
  updatedAtIso: string | null;
  connectedCloudProviders: CloudByosProviderId[];
  decommissioningRequired?: boolean;
  decommissioningReason?: string | null;
  persistenceMode:
    | 'cloud_byos_server_brokered'
    | 'single_device_local_only'
    | 'byos_disconnected';
}

export interface ByosWorkspaceCoordinator {
  getStatus: (workspaceId: string) => Promise<WorkspaceByosStatusSnapshot>;
  assertCanConnect: (
    workspaceId: string,
    targetProvider: ConnectableByosProviderId
  ) => Promise<WorkspaceByosStatusSnapshot>;
  commitConnection: (
    workspaceId: string,
    provider: ConnectableByosProviderId,
    meta?: {
      email?: string | null;
      deviceLabel?: string | null;
      onExclusiveReady?: () => Promise<void>;
    }
  ) => Promise<WorkspaceByosStatusSnapshot>;
  disconnectProvider: (
    workspaceId: string,
    provider: ConnectableByosProviderId,
    meta?: {
      onDisconnectCleanup?: () => Promise<void>;
    }
  ) => Promise<WorkspaceByosStatusSnapshot>;
}

interface StoredWorkspaceByosMeta {
  activeProvider: ActiveByosProviderId;
  accountEmail: string | null;
  deviceLabel: string | null;
  updatedAtIso: string | null;
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

export interface CreateByosWorkspaceCoordinatorOptions {
  tokenStore: GoogleByosTokenStore;
  useFirestore?: boolean;
  firestoreDbGetter?: () => ReturnType<typeof getFirebaseAdminFirestore>;
  durableDir?: string;
}

export function createByosWorkspaceCoordinator(
  options: CreateByosWorkspaceCoordinatorOptions
): ByosWorkspaceCoordinator {
  const memoryState = new Map<string, StoredWorkspaceByosMeta>();
  const workspaceMutexes = new Map<string, Promise<unknown>>();

  const shouldUseFirestore = (): boolean => {
    if (options.useFirestore === true) return true;
    if (options.useFirestore === false) return false;
    if (isTestRuntime()) return false;
    const cfg = resolveFirebaseAdminCredentialConfig();
    return Boolean(cfg.serviceAccount || cfg.projectId || process.env.NODE_ENV === 'production');
  };

  const withWorkspaceMutex = async <T>(workspaceId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceMutexes.get(workspaceId) ?? Promise.resolve();
    const current = prev.catch(() => undefined).then(fn);
    workspaceMutexes.set(workspaceId, current);
    try {
      return await current;
    } finally {
      if (workspaceMutexes.get(workspaceId) === current) {
        workspaceMutexes.delete(workspaceId);
      }
    }
  };

  const durableFilePath = options.durableDir
    ? path.join(path.resolve(options.durableDir), 'byos_workspace_state.json')
    : null;

  const readLocalMeta = async (workspaceId: string): Promise<StoredWorkspaceByosMeta | null> => {
    if (memoryState.has(workspaceId)) {
      return memoryState.get(workspaceId)!;
    }
    if (durableFilePath) {
      try {
        const raw = await fs.readFile(durableFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, StoredWorkspaceByosMeta>;
        if (parsed && typeof parsed === 'object' && parsed[workspaceId]) {
          memoryState.set(workspaceId, parsed[workspaceId]);
          return parsed[workspaceId];
        }
      } catch {
        // File does not exist yet
      }
    }
    return null;
  };

  const writeLocalMeta = async (
    workspaceId: string,
    meta: StoredWorkspaceByosMeta
  ): Promise<void> => {
    memoryState.set(workspaceId, meta);
    if (durableFilePath) {
      await fs.mkdir(path.dirname(durableFilePath), { recursive: true, mode: 0o700 });
      let current: Record<string, StoredWorkspaceByosMeta> = {};
      try {
        const raw = await fs.readFile(durableFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, StoredWorkspaceByosMeta>;
        if (parsed && typeof parsed === 'object') current = parsed;
      } catch {
        current = {};
      }
      current[workspaceId] = meta;
      const tmp = `${durableFilePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(current), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, durableFilePath);
    }
  };

  const inspectCloudTokens = async (
    workspaceId: string
  ): Promise<{
    connectedProviders: CloudByosProviderId[];
    primaryEmail: string | null;
    latestUpdatedAtIso: string | null;
  }> => {
    const found: Array<{
      provider: CloudByosProviderId;
      email: string | null;
      updatedAtIso: string;
    }> = [];
    const inspectableProviders: readonly CloudByosProviderId[] = [
      ...CLOUD_BYOS_PROVIDERS,
      'onedrive',
    ];
    for (const provider of inspectableProviders) {
      const token = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId, provider })
        .catch(() => null);
      if (token) {
        found.push({
          provider,
          email: token.email,
          updatedAtIso: token.updatedAtIso,
        });
      }
    }
    return {
      connectedProviders: found.map((f) => f.provider),
      primaryEmail: found[0]?.email ?? null,
      latestUpdatedAtIso: found[0]?.updatedAtIso ?? null,
    };
  };

  const buildSnapshot = (
    workspaceId: string,
    meta: StoredWorkspaceByosMeta | null,
    cloudInfo: {
      connectedProviders: CloudByosProviderId[];
      primaryEmail: string | null;
      latestUpdatedAtIso: string | null;
    }
  ): WorkspaceByosStatusSnapshot => {
    let activeProvider = meta?.activeProvider || 'none';
    let accountEmail = meta?.accountEmail ?? null;
    const deviceLabel = meta?.deviceLabel ?? null;
    let updatedAtIso = meta?.updatedAtIso ?? null;

    if (activeProvider === 'none' && cloudInfo.connectedProviders.length > 0) {
      activeProvider = cloudInfo.connectedProviders[0];
      accountEmail = accountEmail || cloudInfo.primaryEmail;
      updatedAtIso = updatedAtIso || cloudInfo.latestUpdatedAtIso;
    } else if (
      activeProvider !== 'none' &&
      activeProvider !== 'local-folder' &&
      !cloudInfo.connectedProviders.includes(activeProvider) &&
      cloudInfo.connectedProviders.length > 0
    ) {
      // Defensive sync if meta drifted from actual encrypted cloud credentials
      activeProvider = cloudInfo.connectedProviders[0];
      accountEmail = cloudInfo.primaryEmail;
      updatedAtIso = cloudInfo.latestUpdatedAtIso;
    }

    const decommissioningRequired = isLegacyDecommissionedByosProvider(activeProvider);
    const decommissioningReason = decommissioningRequired
      ? 'Microsoft OneDrive BYOS storage support is being discontinued. Your existing data and credentials are preserved until you export/verify pending changes and explicitly disconnect OneDrive before switching to Google Drive, Dropbox, or Local Folder.'
      : null;

    const persistenceMode: WorkspaceByosStatusSnapshot['persistenceMode'] =
      activeProvider === 'local-folder'
        ? 'single_device_local_only'
        : activeProvider !== 'none'
          ? 'cloud_byos_server_brokered'
          : 'byos_disconnected';

    return {
      workspaceId,
      activeProvider,
      accountEmail,
      deviceLabel,
      updatedAtIso,
      connectedCloudProviders: cloudInfo.connectedProviders,
      decommissioningRequired,
      decommissioningReason,
      persistenceMode,
    };
  };

  const getStatusUnlocked = async (
    workspaceId: string
  ): Promise<WorkspaceByosStatusSnapshot> => {
    const cloudInfo = await inspectCloudTokens(workspaceId);
    if (shouldUseFirestore()) {
      const db = (options.firestoreDbGetter || getFirebaseAdminFirestore)();
      const snap = await db.collection('workspaces').doc(workspaceId).get();
      const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
      const meta: StoredWorkspaceByosMeta | null = data
        ? {
            activeProvider: normalizeByosProviderId(data.activeByosProvider),
            accountEmail:
              typeof data.activeByosAccountEmail === 'string' ? data.activeByosAccountEmail : null,
            deviceLabel:
              typeof data.activeByosDeviceLabel === 'string' ? data.activeByosDeviceLabel : null,
            updatedAtIso:
              typeof data.activeByosUpdatedAtIso === 'string' ? data.activeByosUpdatedAtIso : null,
          }
        : null;
      return buildSnapshot(workspaceId, meta, cloudInfo);
    }

    const localMeta = await readLocalMeta(workspaceId);
    return buildSnapshot(workspaceId, localMeta, cloudInfo);
  };

  const buildConflictError = (
    active: ConnectableByosProviderId,
    target: ConnectableByosProviderId,
    accountEmail: string | null
  ): ByosExclusiveConflictError => {
    const activeLabel = BYOS_PROVIDER_LABELS[active];
    const targetLabel = BYOS_PROVIDER_LABELS[target];
    return new ByosExclusiveConflictError({
      code: 'BYOS_PROVIDER_ALREADY_ACTIVE',
      activeProvider: active,
      targetProvider: target,
      accountEmail,
      message: `${activeLabel} is currently connected as your workspace BYOS provider. Only one BYOS storage provider can be active at a time. Disconnect ${activeLabel} before connecting ${targetLabel}.`,
    });
  };

  return {
    async getStatus(workspaceId) {
      return withWorkspaceMutex(workspaceId, () => getStatusUnlocked(workspaceId));
    },

    async assertCanConnect(workspaceId, targetProvider) {
      if (isLegacyDecommissionedByosProvider(targetProvider)) {
        throw new ByosProviderDiscontinuedError(targetProvider);
      }
      return withWorkspaceMutex(workspaceId, async () => {
        const current = await getStatusUnlocked(workspaceId);
        if (current.activeProvider !== 'none' && current.activeProvider !== targetProvider) {
          throw buildConflictError(
            current.activeProvider,
            targetProvider,
            current.accountEmail
          );
        }
        return current;
      });
    },

    async commitConnection(workspaceId, provider, meta = {}) {
      if (isLegacyDecommissionedByosProvider(provider)) {
        throw new ByosProviderDiscontinuedError(provider);
      }
      return withWorkspaceMutex(workspaceId, async () => {
        const cloudInfo = await inspectCloudTokens(workspaceId);
        const nowIso = new Date().toISOString();

        if (shouldUseFirestore()) {
          const db = (options.firestoreDbGetter || getFirebaseAdminFirestore)();
          const docRef = db.collection('workspaces').doc(workspaceId);
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(docRef);
            const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
            const firestoreActive = normalizeByosProviderId(data?.activeByosProvider);
            const effective = buildSnapshot(
              workspaceId,
              data
                ? {
                    activeProvider: firestoreActive,
                    accountEmail:
                      typeof data.activeByosAccountEmail === 'string'
                        ? data.activeByosAccountEmail
                        : null,
                    deviceLabel:
                      typeof data.activeByosDeviceLabel === 'string'
                        ? data.activeByosDeviceLabel
                        : null,
                    updatedAtIso:
                      typeof data.activeByosUpdatedAtIso === 'string'
                        ? data.activeByosUpdatedAtIso
                        : null,
                  }
                : null,
              cloudInfo
            );
            if (effective.activeProvider !== 'none' && effective.activeProvider !== provider) {
              throw buildConflictError(
                effective.activeProvider,
                provider,
                effective.accountEmail
              );
            }
            if (meta.onExclusiveReady) {
              await meta.onExclusiveReady();
            }
            tx.set(
              docRef,
              {
                activeByosProvider: provider,
                activeByosAccountEmail: meta.email ?? null,
                activeByosDeviceLabel: meta.deviceLabel ?? null,
                activeByosUpdatedAtIso: nowIso,
                storageProvider: provider,
                storageConnected: true,
              },
              { merge: true }
            );
          });
          return getStatusUnlocked(workspaceId);
        }

        const current = await getStatusUnlocked(workspaceId);
        if (current.activeProvider !== 'none' && current.activeProvider !== provider) {
          throw buildConflictError(current.activeProvider, provider, current.accountEmail);
        }
        if (meta.onExclusiveReady) {
          await meta.onExclusiveReady();
        }
        await writeLocalMeta(workspaceId, {
          activeProvider: provider,
          accountEmail: meta.email ?? null,
          deviceLabel: meta.deviceLabel ?? null,
          updatedAtIso: nowIso,
        });
        return getStatusUnlocked(workspaceId);
      });
    },

    async disconnectProvider(workspaceId, provider, meta = {}) {
      return withWorkspaceMutex(workspaceId, async () => {
        const cloudInfo = await inspectCloudTokens(workspaceId);
        const nowIso = new Date().toISOString();

        if (shouldUseFirestore()) {
          const db = (options.firestoreDbGetter || getFirebaseAdminFirestore)();
          const docRef = db.collection('workspaces').doc(workspaceId);
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(docRef);
            const data = snap.exists ? (snap.data() as Record<string, unknown> | undefined) : undefined;
            const firestoreActive = normalizeByosProviderId(data?.activeByosProvider);
            const effective = buildSnapshot(
              workspaceId,
              data
                ? {
                    activeProvider: firestoreActive,
                    accountEmail:
                      typeof data.activeByosAccountEmail === 'string'
                        ? data.activeByosAccountEmail
                        : null,
                    deviceLabel:
                      typeof data.activeByosDeviceLabel === 'string'
                        ? data.activeByosDeviceLabel
                        : null,
                    updatedAtIso:
                      typeof data.activeByosUpdatedAtIso === 'string'
                        ? data.activeByosUpdatedAtIso
                        : null,
                  }
                : null,
              cloudInfo
            );
            if (effective.activeProvider !== 'none' && effective.activeProvider !== provider) {
              throw new ByosExclusiveConflictError({
                code: 'BYOS_DISCONNECT_MISMATCH',
                activeProvider: effective.activeProvider,
                targetProvider: provider,
                accountEmail: effective.accountEmail,
                message: `Cannot disconnect ${BYOS_PROVIDER_LABELS[provider]} because ${BYOS_PROVIDER_LABELS[effective.activeProvider]} is currently active.`,
              });
            }
            if (meta.onDisconnectCleanup) {
              await meta.onDisconnectCleanup();
            }
            tx.set(
              docRef,
              {
                activeByosProvider: 'none',
                activeByosAccountEmail: null,
                activeByosDeviceLabel: null,
                activeByosUpdatedAtIso: nowIso,
                storageProvider: 'none',
                storageConnected: false,
              },
              { merge: true }
            );
          });
          return getStatusUnlocked(workspaceId);
        }

        const current = await getStatusUnlocked(workspaceId);
        if (current.activeProvider !== 'none' && current.activeProvider !== provider) {
          throw new ByosExclusiveConflictError({
            code: 'BYOS_DISCONNECT_MISMATCH',
            activeProvider: current.activeProvider,
            targetProvider: provider,
            accountEmail: current.accountEmail,
            message: `Cannot disconnect ${BYOS_PROVIDER_LABELS[provider]} because ${BYOS_PROVIDER_LABELS[current.activeProvider]} is currently active.`,
          });
        }
        if (meta.onDisconnectCleanup) {
          await meta.onDisconnectCleanup();
        }
        await writeLocalMeta(workspaceId, {
          activeProvider: 'none',
          accountEmail: null,
          deviceLabel: null,
          updatedAtIso: nowIso,
        });
        return getStatusUnlocked(workspaceId);
      });
    },
  };
}
