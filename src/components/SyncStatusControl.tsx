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

export interface SyncStatusControlProps {
  syncUiState: WorkspaceSyncUiState;
  storageProvider: StorageProviderId;
  isCompanyAdmin: boolean;
  onRetrySync: () => Promise<void> | void;
  onArchiveNow: () => Promise<{ ok: boolean; message?: string }>;
  onOpenConflicts: () => void;
  onOpenStorageSettings: () => void;
}

function getProviderLabel(provider: StorageProviderId | 'google-drive' | 'dropbox' | null): string {
  if (provider === 'dropbox') return 'Dropbox';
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

function formatRemainingWindow(ms: number | null): string {
  if (ms === null || ms <= 0) return 'Due after 4h inactivity';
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
  const [manualFeedback, setManualFeedback] = useState<string | null>(null);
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
          label: 'Recovery in progress',
          shortLabel: 'Recovering...',
          toneClass:
            'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
          Icon: RefreshCw,
          spin: true,
        };
      case 'conflict':
        return {
          label: 'Conflict needs attention',
          shortLabel: `Conflicts (${syncUiState.openConflicts.length})`,
          toneClass:
            'bg-amber-50 dark:bg-amber-950/70 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-100',
          Icon: AlertTriangle,
        };
      case 'drive-needs-reconnect':
        return {
          label: `${cloudLabel} needs reconnection`,
          shortLabel: `Reconnect ${cloudLabel}`,
          toneClass:
            'bg-rose-50 dark:bg-rose-950/60 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-200',
          Icon: CloudOff,
        };
      case 'pg-unavailable':
        return {
          label: 'PostgreSQL unavailable',
          shortLabel: 'Team sync paused',
          toneClass:
            'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200',
          Icon: Database,
        };
      case 'archiving':
        return {
          label: `Archiving to ${cloudLabel}`,
          shortLabel: 'Archiving...',
          toneClass:
            'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
          Icon: Archive,
          spin: true,
        };
      case 'verifying-backup':
        return {
          label: `Verifying ${cloudLabel} backup`,
          shortLabel: 'Verifying backup...',
          toneClass:
            'bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200',
          Icon: RefreshCw,
          spin: true,
        };
      case 'waiting-archive':
        return {
          label: `Waiting for ${cloudLabel} archival`,
          shortLabel: 'Synced · Pending archive',
          toneClass:
            'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200',
          Icon: Clock,
        };
      case 'backed-up':
        return {
          label: `Backed up to ${cloudLabel}`,
          shortLabel: `${cloudLabel} Verified`,
          toneClass:
            'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
          Icon: CheckCircle2,
        };
      case 'shared-team':
        return {
          label: 'Shared with team',
          shortLabel: 'Live · Team Synced',
          toneClass:
            'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200',
          Icon: Cloud,
        };
      case 'saved-device':
      default:
        return {
          label: 'Saved on this device',
          shortLabel:
            syncUiState.pendingOutboxCount > 0
              ? `Saved locally (${syncUiState.pendingOutboxCount})`
              : 'Saved on device',
          toneClass:
            'bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200',
          Icon: HardDrive,
        };
    }
  })();

  const Icon = presentation.Icon;
  const isCloudProvider =
    storageProvider === 'google-drive' || storageProvider === 'dropbox';

  const handleManualArchive = async () => {
    setArchivingManual(true);
    setManualFeedback(null);
    try {
      const res = await onArchiveNow();
      setManualFeedback(
        res.ok
          ? `Verified backup completed to ${cloudLabel}.`
          : res.message || 'Archive failed — data remains safely in team sync.'
      );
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
              {syncUiState.storageEngine === 'sqlite-opfs'
                ? 'SQLite OPFS'
                : syncUiState.storageEngine === 'sqlite-memory-idb'
                  ? 'SQLite + IDB'
                  : 'IndexedDB'}
            </span>
          </div>

          <div className="py-3 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400">Pending device queue</span>
              <span className="font-semibold tabular-nums">
                {syncUiState.pendingOutboxCount}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500 dark:text-slate-400">Last verified backup</span>
              <span className="font-medium tabular-nums">
                {formatShortTimestamp(syncUiState.lastVerifiedBackupAt)}
              </span>
            </div>
            {isCloudProvider && (
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400">4-hour quiet archive</span>
                <span className="font-medium tabular-nums">
                  {state === 'backed-up'
                    ? 'Up to date'
                    : formatRemainingWindow(syncUiState.msUntilArchival)}
                </span>
              </div>
            )}
            {syncUiState.archivalError && (
              <p className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-[11px] leading-relaxed">
                {syncUiState.archivalError}
              </p>
            )}
            {manualFeedback && (
              <p className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-[11px] leading-relaxed">
                {manualFeedback}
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
                onClick={() => void onRetrySync()}
                className="flex-1 h-8 px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium cursor-pointer"
              >
                Refresh sync
              </button>

              {isCompanyAdmin && isCloudProvider && (
                <button
                  type="button"
                  data-testid="sync-archive-now-btn"
                  disabled={archivingManual || state === 'archiving' || state === 'verifying-backup'}
                  onClick={() => void handleManualArchive()}
                  className="flex-1 h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                >
                  {archivingManual ? 'Archiving...' : 'Archive now'}
                </button>
              )}
            </div>

            {(state === 'drive-needs-reconnect' || !isCloudProvider) && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenStorageSettings();
                }}
                className="w-full h-8 px-3 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium cursor-pointer"
              >
                Open storage settings
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
