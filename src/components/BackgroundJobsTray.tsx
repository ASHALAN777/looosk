import React, { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Layers,
  Loader2,
  Pause,
  Play,
  X,
  XCircle,
} from 'lucide-react';
import type { BackgroundJobRecord } from '../hooks/useBackgroundJobs';

interface BackgroundJobsTrayProps {
  jobs: BackgroundJobRecord[];
  onCancelJob: (jobId: string) => Promise<void> | void;
  onPauseJob?: (jobId: string) => Promise<void> | void;
  onResumeJob?: (jobId: string) => Promise<void> | void;
  onDismissJob: (jobId: string) => void;
  onClearFinished: () => void;
}

export const BackgroundJobsTray: React.FC<BackgroundJobsTrayProps> = ({
  jobs,
  onCancelJob,
  onPauseJob,
  onResumeJob,
  onDismissJob,
  onClearFinished,
}) => {
  const [collapsed, setCollapsed] = useState(false);

  if (jobs.length === 0) return null;

  const activeCount = jobs.filter(
    (j) => j.status === 'queued' || j.status === 'processing'
  ).length;
  const finishedCount = jobs.length - activeCount;

  return (
    <div
      data-testid="background-jobs-tray"
      className="studio-modal fixed bottom-16 lg:bottom-4 left-4 lg:left-[17rem] z-40 w-[348px] max-w-[calc(100vw-2rem)] overflow-hidden studio-animate-in"
    >
      <div className="px-3.5 py-2.5 bg-[#0B1120] text-white flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {activeCount > 0 ? (
            <Loader2 className="w-3.5 h-3.5 text-blue-400 animate-spin shrink-0" />
          ) : (
            <Layers className="w-3.5 h-3.5 text-slate-300 shrink-0" />
          )}
          <span className="text-xs font-semibold truncate">
            Background Queue ({jobs.length})
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {finishedCount > 0 && (
            <button
              type="button"
              onClick={onClearFinished}
              className="px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:text-white bg-slate-800 hover:bg-slate-700 rounded cursor-pointer"
            >
              Clear done
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-label={collapsed ? 'Expand background queue' : 'Collapse background queue'}
            className="p-1 text-slate-300 hover:text-white rounded cursor-pointer"
          >
            {collapsed ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
          {jobs.slice(0, 8).map((job) => {
            const isActive = job.status === 'queued' || job.status === 'processing';
            const isFailed = job.status === 'failed';
            const isCancelled = job.status === 'cancelled';

            const barColor = isFailed
              ? 'bg-red-600'
              : isCancelled
                ? 'bg-slate-400'
                : job.status === 'completed'
                  ? 'bg-emerald-600'
                  : 'bg-blue-600';

            return (
              <div
                key={job.id}
                data-testid="background-job-item"
                className="p-3 space-y-1.5 bg-white dark:bg-[#0F1623]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    {isActive ? (
                      <Loader2 className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 animate-spin shrink-0 mt-0.5" />
                    ) : isFailed || isCancelled ? (
                      <XCircle
                        className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                          isFailed ? 'text-red-600 dark:text-red-400' : 'text-slate-400'
                        }`}
                      />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {job.label}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                        {job.error || job.progress.message}
                      </p>
                    </div>
                  </div>

                  {isActive || job.status === 'paused' ? (
                    <div className="flex items-center gap-1 shrink-0">
                      {job.status === 'paused' && onResumeJob ? (
                        <button
                          type="button"
                          onClick={() => void onResumeJob(job.id)}
                          className="px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-900/50 hover:bg-amber-50 dark:hover:bg-amber-950/30 rounded cursor-pointer flex items-center gap-1"
                          title="Resume job"
                        >
                          <Play className="w-2.5 h-2.5 fill-current" />
                          Resume
                        </button>
                      ) : isActive && onPauseJob ? (
                        <button
                          type="button"
                          onClick={() => void onPauseJob(job.id)}
                          className="px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] rounded cursor-pointer flex items-center gap-1"
                          title="Pause job"
                        >
                          <Pause className="w-2.5 h-2.5 fill-current" />
                          Pause
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => void onCancelJob(job.id)}
                        className="px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] rounded shrink-0 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onDismissJob(job.id)}
                      aria-label={`Dismiss ${job.label}`}
                      className="p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded shrink-0 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="space-y-1">
                  <div className="h-1.5 w-full bg-slate-100 dark:bg-[#161F30] rounded-sm overflow-hidden">
                    <div
                      className={`h-full transition-all duration-150 ${barColor}`}
                      style={{
                        width: `${Math.max(isActive ? 8 : 0, Math.min(100, job.progress.percent))}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    <span>
                      {job.progress.processed}/{job.progress.total} items
                    </span>
                    <span>{job.progress.percent}%</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
