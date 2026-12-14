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
      className="flex flex-wrap items-center gap-2 px-3.5 py-2 bg-white border border-slate-200 rounded-xl"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 mr-1 shrink-0">
        <Bookmark className="w-3.5 h-3.5 text-slate-400" />
        <span>Views</span>
      </div>

      <button
        type="button"
        onClick={() => onSelectView(null)}
        className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
          activeViewId === null && !hasActiveFilters
            ? 'bg-slate-900 text-white border-slate-900'
            : activeViewId === null
              ? 'bg-slate-100 text-slate-900 border-slate-300'
              : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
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
                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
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
                  : 'border-slate-200 text-slate-400 hover:text-red-600 hover:bg-white'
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
            className="h-7 px-2.5 text-xs bg-white border border-blue-400 rounded-md w-36 focus:outline-none focus:border-blue-600"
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
            className="h-7 px-2 text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            Cancel
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50/70 hover:bg-blue-50 border border-blue-200 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          <span>Save View</span>
        </button>
      )}
    </div>
  );
};
