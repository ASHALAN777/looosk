import React, { useEffect, useMemo, useState } from 'react';
import { Check, Lock, Plus, Search, Trash2 } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { ACTIVITY_TYPES, Activity, ActivityType } from '../types/crm';
import { formatShortDate, isDueToday, isOverdue } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';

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
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
          {(['Open', 'Overdue', 'Completed', 'All'] as ActivityTab[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                tab === t
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t === 'Open' ? 'Open Queue' : t === 'Completed' ? 'Completed Log' : t}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 sm:flex-initial min-w-[180px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search tasks & logs..."
              className="h-9 pl-8 pr-3 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600 w-full sm:w-52"
            />
          </div>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as 'All' | ActivityType)}
            aria-label="Filter by activity type"
            className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          >
            <option value="All">All Types</option>
            {ACTIVITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onNewActivity}
            className="h-9 px-3.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Log Activity</span>
          </button>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100 overflow-hidden">
        {filtered.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm font-medium text-slate-900">No activities in this view</p>
            <p className="text-xs text-slate-500 mt-1">
              Log a call, meeting note, or follow-up task to track outreach.
            </p>
            <button
              type="button"
              onClick={onNewActivity}
              className="mt-3 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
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
              <div key={act.id} className="p-4 sm:p-5 hover:bg-slate-50/70 transition-colors">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-slate-800">{act.type}</span>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span
                        className={`font-mono tabular-nums font-medium ${
                          act.status === 'Completed'
                            ? 'text-emerald-700'
                            : overdue
                              ? 'text-red-700'
                              : dueToday
                                ? 'text-amber-700'
                                : 'text-slate-500'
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
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span className="text-slate-500">{act.priority} priority</span>
                      {act.outcome && (
                        <>
                          <span className="text-slate-300" aria-hidden="true">·</span>
                          <span className="text-emerald-700 font-medium">{act.outcome}</span>
                        </>
                      )}
                    </div>

                    <p className="mt-1 text-sm font-semibold text-slate-900">{act.subject}</p>
                    {act.body && (
                      <p className="mt-1 text-xs text-slate-600 max-w-3xl">{act.body}</p>
                    )}

                    <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
                      {act.contactId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'contact', id: act.contactId })}
                          className="text-blue-600 hover:underline cursor-pointer"
                        >
                          Contact: {act.contactName}
                        </button>
                      )}
                      {act.companyId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'company', id: act.companyId })}
                          className="text-blue-600 hover:underline cursor-pointer"
                        >
                          Company: {act.companyName}
                        </button>
                      )}
                      {act.dealId && (
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'deal', id: act.dealId })}
                          className="text-blue-600 hover:underline cursor-pointer"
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
                        className="px-3 py-1.5 text-xs font-medium text-emerald-700 bg-white border border-slate-200 hover:bg-emerald-50 hover:border-emerald-200 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Complete</span>
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs text-slate-400 px-2">
                        <Lock className="w-3 h-3" />
                        <span>Logged</span>
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => actions.deleteActivity(act.id)}
                      aria-label="Delete activity"
                      className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {isCompleting && (
                  <div className="mt-3 pt-3 border-t border-slate-100 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      type="text"
                      value={outcomeInput}
                      onChange={(e) => setOutcomeInput(e.target.value)}
                      placeholder="Outcome (e.g. Connected, Left Voicemail, Sent Proposal)..."
                      className="flex-1 h-8 px-2.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setCompletingId(null)}
                        className="px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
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
          <div className="px-4 py-3 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
            <span className="font-mono tabular-nums">
              Showing {visibleActivities.length} of {filtered.length} activities
            </span>
            <button
              type="button"
              onClick={() => setVisibleCount((prev) => prev + 50)}
              className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 rounded-md font-medium text-slate-700 cursor-pointer"
            >
              Show 50 more
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
