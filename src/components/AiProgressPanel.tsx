import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Loader2,
  RotateCcw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { VEYLO_AI_BRAND_NAME, VEYLO_AI_PROGRESS_STAGES } from '../lib/aiModels';
import { AiJobStatusResponse } from '../lib/aiJobClient';

interface AiProgressPanelProps {
  status: AiJobStatusResponse | null;
  taskLabel?: string;
  onCancel?: () => void;
  cancelling?: boolean;
  compact?: boolean;
}

function getActiveStageIndex(status: AiJobStatusResponse | null): number {
  if (!status) return 0;
  const ev = status.progressEvent;
  if (status.status === 'completed' || ev === 'completed') {
    return VEYLO_AI_PROGRESS_STAGES.length;
  }
  for (let i = VEYLO_AI_PROGRESS_STAGES.length - 1; i >= 0; i--) {
    if (VEYLO_AI_PROGRESS_STAGES[i].events.includes(ev)) {
      return i;
    }
  }
  if (status.history?.length) {
    for (let j = status.history.length - 1; j >= 0; j--) {
      const hEv = status.history[j].event;
      for (let i = VEYLO_AI_PROGRESS_STAGES.length - 1; i >= 0; i--) {
        if (VEYLO_AI_PROGRESS_STAGES[i].events.includes(hEv)) {
          return i;
        }
      }
    }
  }
  return 0;
}

export const AiProgressPanel: React.FC<AiProgressPanelProps> = ({
  status,
  taskLabel,
  onCancel,
  cancelling = false,
  compact = false,
}) => {
  const activeIdx = getActiveStageIndex(status);
  const isRetrying = status?.status === 'retry_pending' || status?.progressEvent === 'retry_pending';
  const isRefunded = status?.status === 'refunded';
  const isCancelled = status?.status === 'cancelled';
  const isOutcomeUnknown = status?.status === 'outcome_unknown';
  const isCompleted = status?.status === 'completed';

  const canCancel = Boolean(
    onCancel &&
      status &&
      (status.status === 'reserved' || status.status === 'queued' || status.status === 'retry_pending')
  );

  return (
    <div
      data-testid="ai-progress-panel"
      role="status"
      aria-live="polite"
      className={`border rounded-lg bg-slate-50 dark:bg-[#161F30] border-slate-200 dark:border-[#1E293B] ${
        compact ? 'p-3 space-y-2.5' : 'p-4 space-y-3.5'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {isCompleted ? (
            <CheckCircle2 className="w-4 h-4 text-[#059669] dark:text-[#10B981] shrink-0" />
          ) : isRefunded || isCancelled ? (
            <XCircle className="w-4 h-4 text-[#E11D48] dark:text-[#FB7185] shrink-0" />
          ) : isOutcomeUnknown ? (
            <AlertTriangle className="w-4 h-4 text-[#D97706] dark:text-[#FCD34D] shrink-0" />
          ) : (
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
          )}
          <div className="min-w-0">
            <p className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] truncate">
              {taskLabel ? `${VEYLO_AI_BRAND_NAME} · ${taskLabel}` : VEYLO_AI_BRAND_NAME}
            </p>
            <p className="text-[11px] text-slate-600 dark:text-[#94A3B8]">
              {isCompleted
                ? 'Output ready for your review.'
                : isCancelled
                  ? 'Request cancelled and reserved credit refunded.'
                  : isRefunded
                    ? 'Request did not complete. Your credit was refunded automatically.'
                    : isOutcomeUnknown
                      ? 'Reconciling processing status. Your credit has not been charged twice.'
                      : isRetrying
                        ? 'Temporary service delay — retrying automatically without extra credit charge.'
                        : 'Live progress updates from the Veylo AI workspace queue.'}
            </p>
          </div>
        </div>

        {canCancel && (
          <button
            type="button"
            disabled={cancelling}
            onClick={onCancel}
            data-testid="ai-progress-cancel-btn"
            className="px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC] bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-[6px] cursor-pointer disabled:opacity-50 shrink-0"
          >
            {cancelling ? 'Cancelling…' : 'Cancel'}
          </button>
        )}
      </div>

      {/* Real 6-stage milestone timeline — zero fake percentages, zero ETAs */}
      <ol
        className={`grid gap-1.5 ${
          compact ? 'grid-cols-2 sm:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
        }`}
      >
        {VEYLO_AI_PROGRESS_STAGES.map((stage, idx) => {
          const isDone = !isRefunded && !isCancelled && !isOutcomeUnknown && idx < activeIdx;
          const isCurrent =
            !isCompleted && !isRefunded && !isCancelled && !isOutcomeUnknown && idx === activeIdx;
          return (
            <li
              key={stage.step}
              data-stage-step={stage.step}
              data-stage-state={isDone ? 'done' : isCurrent ? 'active' : 'pending'}
              className={`flex items-center gap-2 px-2.5 py-1.5 rounded-[6px] border text-[11px] transition-colors ${
                isDone
                  ? 'bg-white dark:bg-[#0F1623] border-[#059669]/30 dark:border-[#10B981]/30 text-slate-900 dark:text-[#F8FAFC]'
                  : isCurrent
                    ? 'bg-blue-50 dark:bg-[#172554] border-[#2563EB]/40 dark:border-[#3B82F6]/50 text-[#1D4ED8] dark:text-[#93C5FD] font-medium'
                    : 'bg-transparent border-slate-200/70 dark:border-[#1E293B] text-slate-500 dark:text-[#64748B]'
              }`}
            >
              {isDone ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-[#059669] dark:text-[#10B981] shrink-0" />
              ) : isCurrent ? (
                isRetrying && stage.step === 4 ? (
                  <RotateCcw className="w-3.5 h-3.5 text-[#D97706] dark:text-[#FCD34D] animate-spin shrink-0" />
                ) : (
                  <Loader2 className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#3B82F6] animate-spin shrink-0" />
                )
              ) : (
                <Circle className="w-3 h-3 text-slate-400 dark:text-[#475569] shrink-0" />
              )}
              <span className="truncate">{stage.label}</span>
            </li>
          );
        })}
      </ol>

      {(isRefunded || isCancelled || isOutcomeUnknown) && status?.error && (
        <p className="text-[11px] text-[#E11D48] dark:text-[#FB7185] bg-white dark:bg-[#0F1623] border border-[#E11D48]/20 dark:border-[#FB7185]/30 rounded-[6px] px-2.5 py-2">
          {status.error}
        </p>
      )}
    </div>
  );
};
