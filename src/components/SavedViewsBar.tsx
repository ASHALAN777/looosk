import React, { useState } from 'react';
import { Bookmark, Plus, X } from 'lucide-react';
import { SavedCustomView } from '../types/crm';

interface SavedViewsBarProps {
  entity: 'contacts' | 'companies' | 'deals';
  savedViews: SavedCustomView[];
  activeViewId: string | null;
  hasActiveFilters: boolean;
  onSelectView: (view: SavedCustomView | null) => void;
  onSaveView: (name: string) => Promise<void>;
  onDeleteView: (id: string) => Promise<void>;
}

export const SavedViewsBar: React.FC<SavedViewsBarProps> = ({
  entity,
  savedViews,
  activeViewId,
  hasActiveFilters,
  onSelectView,
  onSaveView,
  onDeleteView,
}) => {
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [saving, setSaving] = useState(false);

  const entityViews = savedViews.filter((v) => v.entity === entity && v.pinned !== false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = draftName.trim();
    if (!clean || saving) return;
    setSaving(true);
    try {
      await onSaveView(clean);
      setDraftName('');
      setCreating(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-testid={`saved-views-bar-${entity}`}
      className="studio-card flex flex-wrap items-center gap-2 px-3.5 py-2"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-[#64748B] dark:text-slate-400 mr-1 shrink-0">
        <Bookmark className="w-3.5 h-3.5 text-[#94A3B8] dark:text-slate-500" />
        <span>Views</span>
      </div>

      <button
        type="button"
        onClick={() => onSelectView(null)}
        className={`px-2.5 py-1 text-xs font-medium rounded-md border studio-press whitespace-nowrap shrink-0 cursor-pointer ${
          activeViewId === null && !hasActiveFilters
            ? 'bg-[#0B1120] dark:bg-blue-600 text-white border-[#0B1120] dark:border-blue-600'
            : activeViewId === null
              ? 'bg-[#F1F5F9] dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 border-[rgba(15,23,42,0.14)] dark:border-slate-600'
              : 'bg-white dark:bg-slate-800/80 text-[#64748B] dark:text-slate-300 border-[rgba(15,23,42,0.08)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700'
        }`}
      >
        All
      </button>

      {entityViews.map((view) => {
        const isActive = activeViewId === view.id;
        return (
          <div
            key={view.id}
            className={`inline-flex items-center rounded-md border overflow-hidden transition-colors shrink-0 ${
              isActive
                ? 'bg-blue-600 text-white border-blue-600'
                : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700'
            }`}
          >
            <button
              type="button"
              onClick={() => onSelectView(view)}
              className="px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer"
            >
              {view.name}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void onDeleteView(view.id);
              }}
              aria-label={`Delete saved view ${view.name}`}
              className={`px-1.5 py-1 border-l cursor-pointer ${
                isActive
                  ? 'border-blue-500 text-blue-100 hover:text-white hover:bg-blue-700'
                  : 'border-slate-200 dark:border-slate-700 text-slate-400 dark:text-slate-400 hover:text-red-600 dark:hover:text-rose-400 hover:bg-white dark:hover:bg-slate-900'
              }`}
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        );
      })}

      {creating ? (
        <form onSubmit={handleSubmit} className="inline-flex items-center gap-1.5">
          <input
            type="text"
            autoFocus
            required
            maxLength={48}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            placeholder="View name..."
            className="h-7 px-2.5 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-blue-400 dark:border-blue-500 rounded-md w-36 focus:outline-none focus:border-blue-600"
          />
          <button
            type="submit"
            disabled={saving || !draftName.trim()}
            className="h-7 px-2.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 rounded-md cursor-pointer"
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
          <button
            type="button"
            onClick={() => {
              setCreating(false);
              setDraftName('');
            }}
            className="h-7 px-2 text-xs text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
          >
            Cancel
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="px-2.5 py-1 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50/70 dark:bg-slate-800 hover:bg-blue-50 dark:hover:bg-slate-700 border border-blue-200 dark:border-blue-700/70 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          <span>Save View</span>
        </button>
      )}
    </div>
  );
};
