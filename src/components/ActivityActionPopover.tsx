import React, { useEffect, useRef, useState } from 'react';
import {
  CalendarClock,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  MoreHorizontal,
  Pencil,
} from 'lucide-react';
import { Activity } from '../types/crm';
import { normalizeDateInputValue, offsetDaysISO, todayISO } from '../utils/formatters';

export function computePostponedDueDate(
  currentDueDate: string | undefined,
  addDays: number,
  referenceTodayIso = todayISO()
): string {
  const normalized = currentDueDate ? normalizeDateInputValue(currentDueDate) : '';
  const baseDate = normalized && normalized >= referenceTodayIso ? normalized : referenceTodayIso;
  const parsed = new Date(`${baseDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return offsetDaysISO(addDays);
  }
  parsed.setUTCDate(parsed.getUTCDate() + addDays);
  return parsed.toISOString().slice(0, 10);
}

export function validateRescheduleInput(dueDate: string, meetingTime?: string): string | null {
  const cleanDate = dueDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return 'Enter a valid date (YYYY-MM-DD).';
  }
  const parsed = new Date(`${cleanDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== cleanDate) {
    return 'Enter a real calendar date.';
  }
  const cleanTime = (meetingTime || '').trim();
  if (cleanTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(cleanTime)) {
    return 'Enter time in 24-hour HH:MM format.';
  }
  return null;
}

export interface ActivityActionPopoverProps {
  activity: Activity;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  onComplete: (activityId: string) => Promise<void>;
  onReschedule: (
    activityId: string,
    patch: { dueDate: string; meetingTime?: string }
  ) => Promise<void>;
  onViewDetails: (activity: Activity) => void;
  onEdit?: (activity: Activity) => void;
  canEdit?: boolean;
  compact?: boolean;
  children: React.ReactNode;
}

export const ActivityActionPopover: React.FC<ActivityActionPopoverProps> = ({
  activity,
  isOpen,
  onToggle,
  onClose,
  onComplete,
  onReschedule,
  onViewDetails,
  onEdit,
  canEdit = true,
  compact = false,
  children,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [mode, setMode] = useState<'menu' | 'postpone' | 'reschedule'>('menu');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dueDate, setDueDate] = useState(() =>
    normalizeDateInputValue(activity.dueDate || '') || todayISO()
  );
  const [meetingTime, setMeetingTime] = useState(() => activity.meetingTime || '');

  useEffect(() => {
    if (isOpen) {
      setMode('menu');
      setError(null);
      setDueDate(normalizeDateInputValue(activity.dueDate || '') || todayISO());
      setMeetingTime(activity.meetingTime || '');
    }
  }, [isOpen, activity.dueDate, activity.meetingTime]);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (event: PointerEvent) => {
      if (saving) return;
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, saving, onClose]);

  const runAction = async (fn: () => Promise<void>) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await fn();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save activity update.');
    } finally {
      setSaving(false);
    }
  };

  const handleComplete = () => runAction(() => onComplete(activity.id));

  const handlePostpone = (days: number) => {
    const nextDate = computePostponedDueDate(activity.dueDate, days);
    return runAction(() =>
      onReschedule(activity.id, {
        dueDate: nextDate,
        ...(activity.meetingTime ? { meetingTime: activity.meetingTime } : {}),
      })
    );
  };

  const handleRescheduleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const validationError = validateRescheduleInput(dueDate, meetingTime);
    if (validationError) {
      setError(validationError);
      return;
    }
    const cleanTime = meetingTime.trim();
    return runAction(() =>
      onReschedule(activity.id, {
        dueDate: dueDate.trim(),
        ...(cleanTime ? { meetingTime: cleanTime } : {}),
      })
    );
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid={`activity-action-trigger-${activity.id}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={onToggle}
        className={`w-full text-left flex items-center justify-between gap-2 rounded transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
          compact
            ? 'px-1.5 py-1 hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low'
            : 'px-1.5 py-2.5 hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low'
        }`}
      >
        <div className="min-w-0 flex-1">{children}</div>
        <MoreHorizontal className="w-3.5 h-3.5 text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0 opacity-70" />
      </button>

      {isOpen && (
        <div
          role="menu"
          data-testid={`activity-action-menu-${activity.id}`}
          aria-label={`Actions for ${activity.subject}`}
          className="absolute right-0 top-full mt-1 z-40 w-64 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl p-1.5 text-xs text-slate-900 dark:text-slate-100"
        >
          <div className="px-2 py-1.5 border-b border-slate-100 dark:border-slate-800 mb-1">
            <p className="font-semibold truncate">{activity.subject}</p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {activity.type} · {activity.status}
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="mx-1 mb-1.5 px-2 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-[11px] text-rose-700 dark:text-rose-200"
            >
              {error}
            </div>
          )}

          {mode === 'menu' && (
            <div className="space-y-0.5">
              {activity.status !== 'Completed' && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={saving}
                    onClick={() => void handleComplete()}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center gap-2 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-medium cursor-pointer disabled:opacity-50"
                  >
                    {saving ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{saving ? 'Saving...' : 'Mark as completed'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={saving}
                    onClick={() => {
                      setError(null);
                      setMode('postpone');
                    }}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                  >
                    <Clock className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>Postpone</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={saving}
                    onClick={() => {
                      setError(null);
                      setMode('reschedule');
                    }}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                  >
                    <CalendarClock className="w-3.5 h-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
                    <span>Reschedule</span>
                  </button>
                </>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={saving}
                onClick={() => {
                  onClose();
                  onViewDetails(activity);
                }}
                className="w-full px-2 py-1.5 rounded-lg flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                <span>View details</span>
              </button>
              {canEdit && onEdit && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={saving}
                  onClick={() => {
                    onClose();
                    onEdit(activity);
                  }}
                  className="w-full px-2 py-1.5 rounded-lg flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                >
                  <Pencil className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                  <span>Edit</span>
                </button>
              )}
            </div>
          )}

          {mode === 'postpone' && (
            <div className="p-1 space-y-1.5">
              <p className="px-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                Postpone follow-up by
              </p>
              <div className="grid grid-cols-3 gap-1">
                {[
                  { label: '+1 day', days: 1 },
                  { label: '+3 days', days: 3 },
                  { label: '+1 week', days: 7 },
                ].map((opt) => (
                  <button
                    key={opt.days}
                    type="button"
                    disabled={saving}
                    onClick={() => void handlePostpone(opt.days)}
                    className="h-8 px-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium text-[11px] cursor-pointer disabled:opacity-50 inline-flex items-center justify-center"
                  >
                    {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : opt.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setMode('menu')}
                className="w-full h-7 text-[11px] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer disabled:opacity-50"
              >
                Back
              </button>
            </div>
          )}

          {mode === 'reschedule' && (
            <form onSubmit={handleRescheduleSubmit} className="p-1 space-y-2">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  New due date
                </label>
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  disabled={saving}
                  className="w-full h-8 px-2 text-xs studio-input rounded-lg"
                  required
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                  Time (optional, 24h)
                </label>
                <input
                  type="time"
                  value={meetingTime}
                  onChange={(e) => setMeetingTime(e.target.value)}
                  disabled={saving}
                  className="w-full h-8 px-2 text-xs studio-input rounded-lg"
                />
              </div>
              <div className="flex items-center justify-end gap-1.5 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setMode('menu')}
                  className="h-7 px-2.5 text-[11px] font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                >
                  Back
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="h-7 px-2.5 text-[11px] font-semibold rounded-lg bg-[#2563EB] hover:bg-[#1D4ED8] text-white inline-flex items-center gap-1 cursor-pointer disabled:opacity-60"
                >
                  {saving && <Loader2 className="w-3 h-3 animate-spin" />}
                  <span>{saving ? 'Saving...' : 'Save'}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
};
