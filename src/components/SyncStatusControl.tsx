import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Cloud,
  CloudOff,
  Clock,
  Database,
  HardDrive,
  RefreshCw,
} from 'lucide-react';
import type { StorageProviderId, WorkspaceSyncUiState } from '../types/crm';
import {
  DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES,
  formatIdleDurationLabel,
} from '../lib/drivePersistenceConfig';

export interface SyncStatusControlProps {
  syncUiState: WorkspaceSyncUiState;
  storageProvider: StorageProviderId;
  isCompanyAdmin: boolean;
  onRetrySync: () => Promise<void> | void;
  onArchiveNow: () => Promise<{ ok: boolean; message?: string }>;
  onOpenConflicts: () => void;
  onOpenStorageSettings: () => void;
}

function getProviderLabel(_provider: StorageProviderId | 'google-drive' | null): string {
  return 'Google Drive';
}

function formatShortTimestamp(iso: string | null): string {
  if (!iso) return 'Not archived yet';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not archived yet';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatRemainingWindow(ms: number | null, idleMinutes: number): string {
  const idleLabel = formatIdleDurationLabel(idleMinutes);
  if (ms === null || ms <= 0) return `Due after ${idleLabel} idle`;
  const totalMins = Math.ceil(ms / 60_000);
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs > 0) return `Scheduled in ${hrs}h ${mins}m`;
  return `Scheduled in ${mins}m`;
}

export const SyncStatusControl: React.FC<SyncStatusControlProps> = ({
  syncUiState,
  storageProvider,
  isCompanyAdmin,
  onRetrySync,
  onArchiveNow,
  onOpenConflicts,
  onOpenStorageSettings,
}) => {
  const [open, setOpen] = useState(false);
  const [archivingManual, setArchivingManual] = useState(false);
  const [manualFeedback, setManualFeedback] = useState<{ text: string; isError: boolean } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [open]);

  const cloudLabel = getProviderLabel(syncUiState.lastVerifiedProvider || storageProvider);
  const state = syncUiState.detailedState;
  const isCloudProvider = storageProvider === 'google-drive';
  const pendingDraftCount =
    syncUiState.pendingMemoryDraftsCount ?? syncUiState.pendingOutboxCount ?? 0;

  const presentation: {
    label: string;
    shortLabel: string;
    toneClass: string;
    Icon: React.ComponentType<{ className?: string }>;
    spin?: boolean;
  } = (() => {
    switch (state) {
      case 'restoring':
        return {
          label: 'Restoring workspace',
          shortLabel: 'Restoring...',
          toneClass:
            'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
          Icon: RefreshCw,
          spin: true,
        };
      case 'conflict':
        return {
          label: 'Recovery required',
          shortLabel: `Recovery (${syncUiState.openConflicts.length})`,
          toneClass:
            'bg-amber-50 dark:bg-amber-950/70 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-100',
          Icon: AlertTriangle,
        };
      case 'drive-sync-failed':
        return {
          label: 'Drive sync failed (saved in PostgreSQL)',
          shortLabel: 'Drive Failed',
          toneClass:
            'bg-rose-50 dark:bg-rose-950/60 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-200',
          Icon: AlertTriangle,
        };
      case 'drive-needs-reconnect':
        return {
          label: 'Google Drive verification failed',
          shortLabel: 'Drive Check Failed',
          toneClass:
            'bg-rose-50 dark:bg-rose-950/60 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-200',
          Icon: CloudOff,
        };
      case 'pg-unavailable':
        return {
          label: 'PostgreSQL unavailable',
          shortLabel: 'DB Unavailable',
          toneClass:
            'bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200',
          Icon: Database,
        };
      case 'archiving':
        return {
          label: 'Drive persistence in progress',
          shortLabel: 'Persisting...',
          toneClass:
            'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
          Icon: Archive,
          spin: true,
        };
      case 'verifying-backup':
        return {
          label: 'Verifying Drive persistence',
          shortLabel: 'Verifying Drive...',
          toneClass:
            'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
          Icon: RefreshCw,
          spin: true,
        };
      case 'waiting-archive':
        return {
          label: 'Drive persistence pending',
          shortLabel: 'Drive Pending',
          toneClass:
            'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200',
          Icon: Clock,
        };
      case 'backed-up':
        return {
          label: 'Drive persistence verified',
          shortLabel: 'Drive Verified',
          toneClass:
            'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
          Icon: CheckCircle2,
        };
      case 'shared-team':
        return isCloudProvider
          ? {
              label: 'Workspace ready',
              shortLabel: 'Workspace Ready',
              toneClass:
                'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
              Icon: Cloud,
            }
          : {
              label: 'PostgreSQL Connected',
              shortLabel: 'DB Saved',
              toneClass:
                'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
              Icon: Database,
            };
      case 'saved-device':
      default:
        return {
          label:
            pendingDraftCount > 0
              ? 'Save retry available'
              : isCloudProvider
                ? 'Workspace ready'
                : 'PostgreSQL Connected',
          shortLabel:
            pendingDraftCount > 0
              ? `Retry (${pendingDraftCount})`
              : isCloudProvider
                ? 'Workspace Ready'
                : 'DB Saved',
          toneClass:
            pendingDraftCount > 0
              ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
              : 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
          Icon: isCloudProvider ? HardDrive : Database,
        };
    }
  })();

  const idleMinutes =
    syncUiState.drivePersistenceIdleMinutes ?? DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES;

  const Icon = presentation.Icon;

  const handleManualArchive = async () => {
    setArchivingManual(true);
    setManualFeedback(null);
    try {
      const res = await onArchiveNow();
      setManualFeedback({
        text: res.ok
          ? res.message || `Verified backup completed to ${cloudLabel}.`
          : res.message || 'Archive failed — data remains safely in team sync.',
        isError: !res.ok,
      });
    } finally {
      setArchivingManual(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="sync-status-trigger"
        data-sync-state={state}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={presentation.label}
        className={`h-9 px-2.5 border text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${presentation.toneClass}`}
      >
        <Icon className={`w-3.5 h-3.5 shrink-0 ${presentation.spin ? 'animate-spin' : ''}`} />
        <span className="hidden 2xl:inline tabular-nums">{presentation.shortLabel}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Workspace synchronization status"
          className="absolute right-0 mt-2 w-80 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl p-4 z-50 text-slate-900 dark:text-slate-100"
        >
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Synchronization Status
              </p>
              <p className="text-sm font-semibold mt-0.5">{presentation.label}</p>
            </div>
            <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
              Online-first
            </span>
          </div>

          <div className="py-3 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400">Primary database</span>
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                {syncUiState.postgresAvailable ? 'PostgreSQL (Online-first)' : 'PostgreSQL Unavailable'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400">Pending in-memory drafts</span>
              <span className="font-semibold tabular-nums">
                {pendingDraftCount}
              </span>
            </div>
            {isCloudProvider && (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Drive connection</span>
                  <span
                    className={`font-semibold ${
                      syncUiState.driveReconnectRequired ||
                      syncUiState.driveConnectionStatus === 'needs_reconnect'
                        ? 'text-rose-700 dark:text-rose-300'
                        : syncUiState.driveConnectionStatus === 'ready' ||
                            syncUiState.driveConnectionStatus === 'connected'
                          ? 'text-emerald-700 dark:text-emerald-300'
                          : 'text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    {syncUiState.driveReconnectRequired ||
                    syncUiState.driveConnectionStatus === 'needs_reconnect'
                      ? 'Reconnect required'
                      : syncUiState.driveConnectionStatus === 'ready' ||
                          syncUiState.driveConnectionStatus === 'connected'
                        ? 'Connected'
                        : syncUiState.driveConnectionStatus === 'provisioning'
                          ? 'Provisioning...'
                          : syncUiState.driveConnectionStatus === 'disconnected'
                            ? 'Disconnected'
                            : 'Configured'}
                  </span>
                </div>
                {syncUiState.driveSyncStatus && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">Drive sync status</span>
                    <span
                      className={`font-semibold ${
                        syncUiState.driveSyncStatus === 'needs_reconnect' ||
                        syncUiState.driveSyncStatus === 'failed'
                          ? 'text-rose-700 dark:text-rose-300'
                          : syncUiState.driveSyncStatus === 'synced'
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {syncUiState.driveSyncStatus === 'synced'
                        ? 'Synced & verified'
                        : syncUiState.driveSyncStatus === 'syncing'
                          ? 'Syncing...'
                          : syncUiState.driveSyncStatus === 'pending'
                            ? 'Pending sync'
                            : syncUiState.driveSyncStatus === 'failed'
                              ? 'Failed (retrying)'
                              : syncUiState.driveSyncStatus === 'needs_reconnect'
                                ? 'Paused — reconnect Drive'
                                : 'Idle'}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 dark:text-slate-400">Last verified Drive save</span>
                  <span className="font-medium tabular-nums">
                    {formatShortTimestamp(syncUiState.lastVerifiedBackupAt)}
                    {syncUiState.parquetCodec ? ` · ${syncUiState.parquetCodec}` : ''}
                  </span>
                </div>
                {(typeof syncUiState.pendingDriveOpsCount === 'number' ||
                  typeof syncUiState.failedDriveOpsCount === 'number') && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">Drive changes</span>
                    <span className="font-medium tabular-nums">
                      {syncUiState.pendingDriveOpsCount ?? 0} pending
                      {(syncUiState.failedDriveOpsCount ?? 0) > 0
                        ? ` · ${syncUiState.failedDriveOpsCount} failed`
                        : ''}
                    </span>
                  </div>
                )}
                {syncUiState.driveNextRetryAt && (syncUiState.failedDriveOpsCount ?? 0) > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">Next Drive retry</span>
                    <span className="font-medium tabular-nums">
                      {formatShortTimestamp(syncUiState.driveNextRetryAt)}
                    </span>
                  </div>
                )}
                {syncUiState.driveSyncStatus ||
                (syncUiState.driveConnectionStatus &&
                  syncUiState.driveConnectionStatus !== 'not_provisioned') ? (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">Sync mode</span>
                    <span className="font-medium text-slate-800 dark:text-slate-100">
                      Continuous PostgreSQL → Drive
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-slate-400">
                      {formatIdleDurationLabel(idleMinutes)} idle persistence
                    </span>
                    <span className="font-medium tabular-nums">
                      {state === 'backed-up'
                        ? 'Up to date'
                        : formatRemainingWindow(syncUiState.msUntilArchival, idleMinutes)}
                    </span>
                  </div>
                )}
              </>
            )}
            {(syncUiState.restoreError || state === 'pg-unavailable') && (
              <p className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-[11px] leading-relaxed">
                {syncUiState.restoreError ||
                  'Unable to connect to your CRM database. Changes have not been confirmed as saved.'}
              </p>
            )}
            {(syncUiState.archivalError || syncUiState.driveLastError) && (
              <p className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-[11px] leading-relaxed">
                {syncUiState.driveLastError || syncUiState.archivalError}
              </p>
            )}
            {manualFeedback && (
              <p
                className={`p-2 rounded-lg border text-[11px] leading-relaxed ${
                  manualFeedback.isError
                    ? 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                    : 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                }`}
              >
                {manualFeedback.text}
              </p>
            )}
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-col gap-2">
            {syncUiState.openConflicts.length > 0 && (
              <button
                type="button"
                data-testid="sync-review-conflicts-btn"
                onClick={() => {
                  setOpen(false);
                  onOpenConflicts();
                }}
                className="w-full h-8 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold cursor-pointer"
              >
                Review conflicts ({syncUiState.openConflicts.length})
              </button>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="sync-retry-btn"
                onClick={() => void onRetrySync()}
                className="flex-1 h-8 px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium cursor-pointer"
              >
                {(syncUiState.pendingMemoryDraftsCount ?? syncUiState.pendingOutboxCount) > 0
                  ? 'Retry pending'
                  : 'Refresh sync'}
              </button>

              {isCompanyAdmin && isCloudProvider && (
                <button
                  type="button"
                  data-testid="sync-archive-now-btn"
                  disabled={
                    archivingManual ||
                    state === 'archiving' ||
                    state === 'verifying-backup' ||
                    state === 'drive-needs-reconnect'
                  }
                  onClick={() => void handleManualArchive()}
                  className="flex-1 h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                >
                  {archivingManual
                    ? 'Syncing...'
                    : syncUiState.driveSyncStatus
                      ? 'Sync to Drive'
                      : 'Archive now'}
                </button>
              )}
            </div>

            {(state === 'drive-needs-reconnect' ||
              syncUiState.driveReconnectRequired ||
              !isCloudProvider) && (
              <button
                type="button"
                data-testid="sync-reconnect-drive-btn"
                onClick={() => {
                  setOpen(false);
                  onOpenStorageSettings();
                }}
                className={`w-full h-8 px-3 rounded-lg text-xs font-semibold cursor-pointer ${
                  state === 'drive-needs-reconnect' || syncUiState.driveReconnectRequired
                    ? 'bg-rose-600 hover:bg-rose-700 text-white'
                    : 'border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 font-medium'
                }`}
              >
                {state === 'drive-needs-reconnect' || syncUiState.driveReconnectRequired
                  ? 'Reconnect Google Drive'
                  : 'Open storage settings'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
