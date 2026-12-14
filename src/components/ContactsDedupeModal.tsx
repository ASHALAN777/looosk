import React, { useState } from 'react';
import { GitMerge, X } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { Contact } from '../types/crm';

export interface DuplicateGroup {
  key: string;
  reason: string;
  items: Contact[];
}

interface ContactsDedupeModalProps {
  duplicateGroups: DuplicateGroup[];
  actions: CrmActions;
  onClose: () => void;
}

export const ContactsDedupeModal: React.FC<ContactsDedupeModalProps> = ({
  duplicateGroups,
  actions,
  onClose,
}) => {
  const [selectedPrimaryByGroup, setSelectedPrimaryByGroup] = useState<Record<string, string>>({});
  const [mergingGroupKey, setMergingGroupKey] = useState<string | null>(null);

  const handleMergeGroup = async (group: DuplicateGroup) => {
    const primaryId = selectedPrimaryByGroup[group.key] || group.items[0].id;
    const duplicates = group.items.filter((c) => c.id !== primaryId);
    if (duplicates.length === 0) return;
    setMergingGroupKey(group.key);
    try {
      for (const dup of duplicates) {
        await actions.mergeDuplicateContacts(primaryId, dup.id);
      }
    } finally {
      setMergingGroupKey(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
      <div
        className="fixed inset-0 bg-slate-900/45"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-3xl bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-900 font-display truncate">
              Duplicate Contact Merger
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Pick the primary record to keep. Open deals, tasks, quotes, tags, and notes from duplicates are preserved and moved over.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close duplicate merger"
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
          {duplicateGroups.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-600">
              No duplicate contacts remaining. Your directory is clean.
            </div>
          ) : (
            duplicateGroups.map((group) => {
              const primaryId = selectedPrimaryByGroup[group.key] || group.items[0].id;
              return (
                <div
                  key={group.key}
                  className="border border-slate-200 rounded-xl p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-amber-800">
                      {group.reason} · {group.items.length} records
                    </span>
                    <button
                      type="button"
                      disabled={mergingGroupKey === group.key}
                      onClick={() => handleMergeGroup(group)}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <GitMerge className="w-3.5 h-3.5" />
                      <span>
                        {mergingGroupKey === group.key ? 'Merging...' : 'Merge Into Primary'}
                      </span>
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {group.items.map((c) => {
                      const isPrimary = primaryId === c.id;
                      return (
                        <label
                          key={c.id}
                          className={`p-3 border rounded-lg cursor-pointer transition-colors ${
                            isPrimary
                              ? 'border-blue-600 bg-blue-50/40'
                              : 'border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="radio"
                                name={`primary_${group.key}`}
                                checked={isPrimary}
                                onChange={() =>
                                  setSelectedPrimaryByGroup((prev) => ({
                                    ...prev,
                                    [group.key]: c.id,
                                  }))
                                }
                              />
                              <span className="text-sm font-semibold text-slate-900 truncate">
                                {c.firstName} {c.lastName}
                              </span>
                            </div>
                            <span className="text-xs font-medium text-slate-600">
                              {isPrimary ? 'Primary' : 'Duplicate'}
                            </span>
                          </div>
                          <div className="mt-2 space-y-0.5 text-xs text-slate-600 pl-5">
                            <p className="truncate">{c.email}</p>
                            <p className="font-mono tabular-nums">{c.phone || 'No phone'}</p>
                            <p className="truncate">
                              {[c.companyName, c.jobTitle].filter(Boolean).join(' · ') ||
                                'No company'}
                            </p>
                            <p className="font-mono tabular-nums text-slate-500">
                              Score {c.leadScore} · {c.lifecycleStage}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
          <span className="text-xs text-slate-500 font-mono tabular-nums">
            {duplicateGroups.length} duplicate {duplicateGroups.length === 1 ? 'group' : 'groups'} remaining
          </span>
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
