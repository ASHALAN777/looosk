import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, GitMerge, X } from 'lucide-react';
import type { SyncConflictUiRecord } from '../types/crm';

export interface ConflictResolutionDrawerProps {
  open: boolean;
  conflicts: SyncConflictUiRecord[];
  onClose: () => void;
  onResolveConflict: (params: {
    conflictId: string;
    strategy: 'keep_local' | 'keep_remote' | 'custom_merge' | 'restore_deleted';
    mergedData?: Record<string, unknown>;
  }) => Promise<boolean>;
}

function formatFieldVal(val: unknown): string {
  if (val === undefined || val === null || val === '') return 'Empty';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function formatConflictKind(kind: SyncConflictUiRecord['conflictType']): string {
  switch (kind) {
    case 'delete_vs_edit':
      return 'Delete vs Concurrent Edit';
    case 'relationship':
      return 'Relationship Conflict';
    case 'ownership':
      return 'Ownership Conflict';
    default:
      return 'Same-Field Concurrent Edit';
  }
}

export const ConflictResolutionDrawer: React.FC<ConflictResolutionDrawerProps> = ({
  open,
  conflicts,
  onClose,
  onResolveConflict,
}) => {
  const [selectedId, setSelectedId] = useState<string>('');
  const [fieldChoices, setFieldChoices] = useState<Record<string, 'local' | 'remote' | 'custom'>>({});
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  const active = conflicts.find((c) => c.conflictId === selectedId) || conflicts[0] || null;

  useEffect(() => {
    if (!active) return;
    setSelectedId(active.conflictId);
    const initialChoices: Record<string, 'local' | 'remote' | 'custom'> = {};
    const initialCustom: Record<string, string> = {};
    for (const f of active.conflictingFields) {
      initialChoices[f] = 'remote';
      initialCustom[f] = formatFieldVal(active.remoteData[f]);
    }
    setFieldChoices(initialChoices);
    setCustomValues(initialCustom);
  }, [active?.conflictId]);

  if (!open) return null;

  const handleQuickResolve = async (
    strategy: 'keep_local' | 'keep_remote' | 'restore_deleted'
  ) => {
    if (!active) return;
    setSubmitting(true);
    try {
      await onResolveConflict({
        conflictId: active.conflictId,
        strategy,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCustomApply = async () => {
    if (!active) return;
    setSubmitting(true);
    try {
      const mergedData: Record<string, unknown> = { ...active.remoteData };
      for (const field of active.conflictingFields) {
        const pick = fieldChoices[field] || 'remote';
        if (pick === 'local') {
          mergedData[field] = active.localData[field];
        } else if (pick === 'custom') {
          const raw = customValues[field] ?? '';
          const origSample = active.remoteData[field] ?? active.localData[field];
          if (typeof origSample === 'number' && Number.isFinite(Number(raw))) {
            mergedData[field] = Number(raw);
          } else {
            mergedData[field] = raw;
          }
        } else {
          mergedData[field] = active.remoteData[field];
        }
      }
      await onResolveConflict({
        conflictId: active.conflictId,
        strategy: 'custom_merge',
        mergedData,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/40 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="Synchronization Conflict Resolution"
    >
      <div className="w-full max-w-xl bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-700 h-full flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Resolve Sync Conflicts
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Disjoint field changes auto-merge; conflicting fields await your decision.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close conflict resolution drawer"
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {conflicts.length === 0 ? (
            <div className="py-12 text-center">
              <Check className="w-8 h-8 text-emerald-600 mx-auto mb-2" />
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                No remaining synchronization conflicts.
              </p>
            </div>
          ) : (
            <>
              {conflicts.length > 1 && (
                <div className="flex items-center gap-2 overflow-x-auto pb-1">
                  {conflicts.map((c, idx) => (
                    <button
                      key={c.conflictId}
                      type="button"
                      onClick={() => setSelectedId(c.conflictId)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap cursor-pointer ${
                        active?.conflictId === c.conflictId
                          ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-400 text-amber-900 dark:text-amber-100'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      #{idx + 1} · {c.module}
                    </button>
                  ))}
                </div>
              )}

              {active && (
                <div className="space-y-4">
                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-800 dark:text-slate-100 uppercase tracking-wide">
                        {active.module} · {active.recordId}
                      </span>
                      <span className="font-medium text-amber-700 dark:text-amber-300">
                        {formatConflictKind(active.conflictType)}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-3">
                    {active.conflictingFields.map((field) => (
                      <div
                        key={field}
                        className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden"
                      >
                        <div className="px-3.5 py-2 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Field: {field}
                        </div>
                        <div className="p-3.5 space-y-2.5 text-xs">
                          <div className="text-slate-500 dark:text-slate-400">
                            Original Base:{' '}
                            <span className="font-mono text-slate-700 dark:text-slate-300">
                              {formatFieldVal(active.baseData[field])}
                            </span>
                          </div>

                          <label className="flex items-start gap-2.5 p-2 rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                            <input
                              type="radio"
                              name={`choice_${active.conflictId}_${field}`}
                              checked={fieldChoices[field] === 'local'}
                              onChange={() =>
                                setFieldChoices((prev) => ({ ...prev, [field]: 'local' }))
                              }
                            />
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                Your local edit
                              </div>
                              <div className="font-mono text-slate-700 dark:text-slate-300 break-words">
                                {formatFieldVal(active.localData[field])}
                              </div>
                            </div>
                          </label>

                          <label className="flex items-start gap-2.5 p-2 rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                            <input
                              type="radio"
                              name={`choice_${active.conflictId}_${field}`}
                              checked={fieldChoices[field] === 'remote'}
                              onChange={() =>
                                setFieldChoices((prev) => ({ ...prev, [field]: 'remote' }))
                              }
                            />
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                Team's current value
                              </div>
                              <div className="font-mono text-slate-700 dark:text-slate-300 break-words">
                                {formatFieldVal(active.remoteData[field])}
                              </div>
                            </div>
                          </label>

                          <label className="flex items-start gap-2.5 p-2 rounded-lg border border-slate-200 dark:border-slate-700 cursor-pointer">
                            <input
                              type="radio"
                              name={`choice_${active.conflictId}_${field}`}
                              checked={fieldChoices[field] === 'custom'}
                              onChange={() =>
                                setFieldChoices((prev) => ({ ...prev, [field]: 'custom' }))
                              }
                            />
                            <div className="flex-1 min-w-0 space-y-1.5">
                              <div className="font-semibold text-slate-900 dark:text-slate-100">
                                Custom value
                              </div>
                              <input
                                type="text"
                                value={customValues[field] ?? ''}
                                onFocus={() =>
                                  setFieldChoices((prev) => ({ ...prev, [field]: 'custom' }))
                                }
                                onChange={(e) =>
                                  setCustomValues((prev) => ({
                                    ...prev,
                                    [field]: e.target.value,
                                  }))
                                }
                                className="w-full px-2.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-950 text-xs font-mono"
                              />
                            </div>
                          </label>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {active && (
          <div className="px-5 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleQuickResolve('keep_local')}
                className="h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                Keep mine
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleQuickResolve('keep_remote')}
                className="h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                Use team's
              </button>
              {active.conflictType === 'delete_vs_edit' && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleQuickResolve('restore_deleted')}
                  className="h-9 px-3 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-900 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  Restore record
                </button>
              )}
            </div>

            <button
              type="button"
              data-testid="apply-conflict-resolution-btn"
              disabled={submitting}
              onClick={() => void handleCustomApply()}
              className="h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <GitMerge className="w-3.5 h-3.5" />
              {submitting ? 'Applying...' : 'Apply resolution'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
