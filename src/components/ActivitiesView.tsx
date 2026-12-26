import React, { useEffect, useMemo, useState } from 'react';
import { Check, CheckSquare, Lock, Plus, Search, Trash2 } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { ACTIVITY_TYPES, Activity, ActivityType } from '../types/crm';
import { formatShortDate, isDueToday, isOverdue } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';
import { SectionHeader } from './SectionHeader';

interface ActivitiesViewProps {
  activities: Activity[];
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onNewActivity: () => void;
}

type ActivityTab = 'Open' | 'Overdue' | 'Completed' | 'All';

export const ActivitiesView: React.FC<ActivitiesViewProps> = ({
  activities,
  actions,
  onSelectRecord,
  onNewActivity,
}) => {
  const [tab, setTab] = useState<ActivityTab>('Open');
  const [typeFilter, setTypeFilter] = useState<'All' | ActivityType>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(50);
  const [completingId, setCompletingId] = useState<string | null>(null);
  const [outcomeInput, setOutcomeInput] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
      setVisibleCount(50);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const filtered = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    return activities.filter((a) => {
      if (tab === 'Open' && a.status !== 'Open') return false;
      if (tab === 'Overdue' && (a.status !== 'Open' || !isOverdue(a.dueDate))) return false;
      if (tab === 'Completed' && a.status !== 'Completed') return false;
      if (typeFilter !== 'All' && a.type !== typeFilter) return false;
      if (
        q &&
        !`${a.subject} ${a.body} ${a.contactName} ${a.companyName} ${a.dealTitle}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [activities, tab, typeFilter, debouncedQuery]);

  const visibleActivities = useMemo(
    () => filtered.slice(0, visibleCount),
    [filtered, visibleCount]
  );

  const handleCompleteConfirm = async (id: string) => {
    await actions.completeActivity(id, outcomeInput.trim() || 'Completed');
    setCompletingId(null);
    setOutcomeInput('');
  };

  return (
    <div className="space-y-4">
      <SectionHeader
        flushTop
        icon={CheckSquare}
        title="Activities"
        subtitle="Stay ahead of calls, follow-ups, tasks, and completed customer interactions"
        titleMeta={
          <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            · {filtered.length} {filtered.length === 1 ? 'item' : 'items'}
          </span>
        }
        rightContent={
          <button
            type="button"
            onClick={onNewActivity}
            className="studio-press h-8 px-3.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Log Activity</span>
          </button>
        }
      />
      <div className="studio-card p-3.5 flex flex-col xl:flex-row xl:items-center justify-between gap-3.5">
        <div className="studio-segmented flex flex-wrap items-center gap-1 self-start">
          {(['Open', 'Overdue', 'Completed', 'All'] as ActivityTab[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={`studio-press px-3 py-1.5 text-xs font-medium rounded-[6px] whitespace-nowrap shrink-0 cursor-pointer ${
                tab === t
                  ? 'bg-white dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 ring-1 ring-[rgba(15,23,42,0.08)] dark:ring-slate-700'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
              }`}
            >
              {t === 'Open' ? 'Open Queue' : t === 'Completed' ? 'Completed Log' : t}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 sm:flex-initial min-w-[180px]">
            <Search className="w-4 h-4 text-[#94A3B8] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search tasks & logs..."
              className="studio-input h-9 pl-8 pr-3 text-sm w-full sm:w-52"
            />
          </div>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as 'All' | ActivityType)}
            aria-label="Filter by activity type"
            className="studio-input h-9 px-3 text-sm"
          >
            <option value="All">All Types</option>
            {ACTIVITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="studio-card divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800 overflow-hidden">
        {filtered.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100">No activities in this view</p>
            <p className="text-xs text-[#64748B] dark:text-slate-400 mt-1">
              Log a call, meeting note, or follow-up task to track outreach.
            </p>
            <button
              type="button"
              onClick={onNewActivity}
              className="studio-press mt-3 px-4 py-2 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
            >
              Log Activity
            </button>
          </div>
        ) : (
          visibleActivities.map((act) => {
            const overdue = act.status === 'Open' && isOverdue(act.dueDate);
            const dueToday = act.status === 'Open' && isDueToday(act.dueDate);
            const isCompleting = completingId === act.id;

            return (
              <div key={act.id} className="p-4 sm:p-5 hover:bg-[#F4F7FA] dark:hover:bg-slate-800/60 transition-colors">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">{act.type}</span>
                      <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                      <span
                        className={`font-mono tabular-nums font-medium ${
                          act.status === 'Completed'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : overdue
                              ? 'text-red-700 dark:text-red-400'
                              : dueToday
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {act.status === 'Completed'
                          ? `Completed · ${formatShortDate(act.dueDate)}`
                          : overdue
                            ? `Overdue · ${formatShortDate(act.dueDate)}`
                            : dueToday
                              ? `Due today · ${formatShortDate(act.dueDate)}`
                              : formatShortDate(act.dueDate)}
                      </span>
                      <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                      <span className="text-slate-500 dark:text-slate-400">{act.priority} priority</span>
                      {act.outcome && (
                        <>
                          <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">·</span>
                          <span className="text-emerald-700 dark:text-emerald-400 font-medium">{act.outcome}</span>
                        </>
                      )}
                    </div>

                    <p className="mt-1 text-sm font-semibold text-slate-900 dark:text-slate-100">{act.subject}</p>
                    {act.body && (
                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 max-w-3xl">{act.body}</p>
                    )}

                    <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
                      {act.contactId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'contact', id: act.contactId })}
                          className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          Contact: {act.contactName}
                        </button>
                      )}
                      {act.companyId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'company', id: act.companyId })}
                          className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          Company: {act.companyName}
                        </button>
                      )}
                      {act.dealId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'deal', id: act.dealId })}
                          className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          Deal: {act.dealTitle}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
                    {act.status === 'Open' ? (
                      <button
                        type="button"
                        onClick={() => {
                          setCompletingId(act.id);
                          setOutcomeInput('Connected');
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-emerald-700/70 hover:bg-emerald-50 dark:hover:bg-slate-700 hover:border-emerald-200 dark:hover:border-emerald-600 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Complete</span>
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs text-slate-400 dark:text-slate-500 px-2">
                        <Lock className="w-3 h-3" />
                        <span>Logged</span>
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => actions.deleteActivity(act.id)}
                      aria-label="Delete activity"
                      className="p-1.5 text-slate-400 dark:text-rose-300 hover:text-red-600 dark:hover:text-rose-200 rounded-lg cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {isCompleting && (
                  <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      type="text"
                      value={outcomeInput}
                      onChange={(e) => setOutcomeInput(e.target.value)}
                      placeholder="Outcome (e.g. Connected, Left Voicemail, Sent Proposal)..."
                      className="flex-1 h-8 px-2.5 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md focus:outline-none focus:border-blue-600"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setCompletingId(null)}
                        className="px-2.5 py-1.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCompleteConfirm(act.id)}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
                      >
                        Save Outcome
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
        {filtered.length > visibleCount && (
          <div className="px-4 py-2.5 bg-[#F4F7FA] dark:bg-slate-800/80 flex items-center justify-between text-xs text-[#64748B] dark:text-slate-400">
            <span className="font-mono tabular-nums">
              Showing {visibleActivities.length} of {filtered.length} activities
            </span>
            <button
              type="button"
              onClick={() => setVisibleCount((prev) => prev + 50)}
              className="studio-press px-3 py-1.5 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-600 hover:bg-[#F1F5F9] dark:hover:bg-slate-700 rounded-md font-medium text-[#334155] dark:text-slate-200 cursor-pointer"
            >
              Show 50 more
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
