import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Lock, Trash2 } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { usePerformanceMonitor } from '../hooks/usePerformanceMonitor';
import {
  CurrencyCode,
  Deal,
  InterfaceMode,
  PRIORITIES,
  PipelineStageConfig,
  TeamMember,
} from '../types/crm';
import {
  convertToBaseCurrency,
  getCurrencyStep,
  roundCurrencyAmount,
} from '../utils/currency';
import { formatCurrency, formatShortDate } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';
import { VirtualizedTable } from './VirtualizedTable';

interface DealsTableViewProps {
  deals: Deal[];
  stages: PipelineStageConfig[];
  teamMembers?: TeamMember[];
  interfaceMode: InterfaceMode;
  currency: CurrencyCode;
  actions: CrmActions;
  resetScrollKey?: string;
  onSelectRecord: (record: SelectedRecord) => void;
  onInlineStageChange: (deal: Deal, nextStage: string) => Promise<void>;
}

export const DealsTableView: React.FC<DealsTableViewProps> = ({
  deals,
  stages,
  teamMembers = [],
  interfaceMode,
  currency,
  actions,
  resetScrollKey,
  onSelectRecord,
  onInlineStageChange,
}) => {
  usePerformanceMonitor('DealsTableView');
  const [editingValueId, setEditingValueId] = useState<string | null>(null);
  const [valueDraft, setValueDraft] = useState('');

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkStageDraft, setBulkStageDraft] = useState<string>(stages[0]?.stage || '');
  const [bulkOwnerDraft, setBulkOwnerDraft] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkTrashOpen, setConfirmBulkTrashOpen] = useState(false);

  useEffect(() => {
    if (stages.length > 0 && !stages.some((s) => s.stage === bulkStageDraft)) {
      setBulkStageDraft(stages[0].stage);
    }
  }, [stages, bulkStageDraft]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(deals.map((d) => d.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [deals]);

  const ownerSuggestions = useMemo(() => {
    const set = new Set<string>();
    teamMembers.forEach((m) => {
      if (m.name?.trim()) set.add(m.name.trim());
    });
    deals.forEach((d) => {
      if (d.ownerName?.trim()) set.add(d.ownerName.trim());
    });
    return Array.from(set).sort();
  }, [teamMembers, deals]);

  const lockedSelectedCount = useMemo(
    () => deals.filter((d) => selectedIds.has(d.id) && d.status !== 'Open').length,
    [deals, selectedIds]
  );

  const commitValueEdit = async (deal: Deal) => {
    if (editingValueId !== deal.id) return;
    setEditingValueId(null);
    const dealCurr = deal.currencyCode || currency;
    const parsed = roundCurrencyAmount(
      Math.max(0, Math.min(1000000000, Number(valueDraft) || 0)),
      dealCurr
    );
    if (parsed !== deal.value) {
      await actions.updateDeal(deal.id, { value: parsed });
    }
  };

  const allSelected = deals.length > 0 && deals.every((d) => selectedIds.has(d.id));

  return (
    <div className="space-y-3">
      {selectedIds.size > 0 && (
        <div
          data-testid="deals-bulk-action-bar"
          className="bg-blue-50/90 border border-blue-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs font-semibold text-blue-900 font-mono tabular-nums">
              {selectedIds.size} selected
            </span>
            {lockedSelectedCount > 0 && (
              <span className="text-[11px] text-amber-800">
                ({lockedSelectedCount} closed deal{lockedSelectedCount === 1 ? '' : 's'} skipped for stage/owner edits)
              </span>
            )}
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-blue-700 hover:underline cursor-pointer"
            >
              Clear
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <select
                value={bulkStageDraft}
                onChange={(e) => setBulkStageDraft(e.target.value)}
                aria-label="Bulk deal stage"
                className="h-8 px-2 text-xs bg-white border border-blue-200 rounded-md"
              >
                {stages.map((s) => (
                  <option key={s.id} value={s.stage}>
                    {s.stage}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={bulkBusy || !bulkStageDraft}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateDeals(Array.from(selectedIds), {
                      stage: bulkStageDraft,
                    });
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-2.5 text-xs font-medium text-slate-800 bg-white border border-blue-200 hover:bg-slate-50 rounded-md cursor-pointer disabled:opacity-50"
              >
                Apply Stage
              </button>
            </div>

            <div className="flex items-center gap-1">
              <input
                type="text"
                list="deals-bulk-owners"
                value={bulkOwnerDraft}
                onChange={(e) => setBulkOwnerDraft(e.target.value)}
                placeholder="Assign owner..."
                aria-label="Bulk assign deal owner"
                className="h-8 px-2 text-xs bg-white border border-blue-200 rounded-md w-32"
              />
              <datalist id="deals-bulk-owners">
                {ownerSuggestions.map((owner) => (
                  <option key={owner} value={owner} />
                ))}
              </datalist>
              <button
                type="button"
                disabled={bulkBusy || !bulkOwnerDraft.trim()}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateDeals(Array.from(selectedIds), {
                      ownerName: bulkOwnerDraft.trim(),
                    });
                    setBulkOwnerDraft('');
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-2.5 text-xs font-medium text-slate-800 bg-white border border-blue-200 hover:bg-slate-50 rounded-md cursor-pointer disabled:opacity-50"
              >
                Assign
              </button>
            </div>

            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => setConfirmBulkTrashOpen(true)}
              className="h-8 px-3 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Move to Trash</span>
            </button>
          </div>
        </div>
      )}

      <div className="studio-card overflow-hidden">
        <VirtualizedTable
          items={deals}
          getRowKey={(deal) => deal.id}
          estimateSize={44}
          colSpan={interfaceMode === 'complete' ? 9 : 6}
          resetScrollKey={resetScrollKey}
          dataTestId="deals-virtualized-table"
          header={
            <tr className="bg-[#F4F7FA] border-b border-[rgba(15,23,42,0.08)] text-[11px] font-medium text-[#64748B]">
              <th className="py-2.5 px-3 w-10">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={() => {
                    if (allSelected) setSelectedIds(new Set());
                    else setSelectedIds(new Set(deals.map((d) => d.id)));
                  }}
                  aria-label="Select all deals"
                  className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
              </th>
              <th className="py-2.5 px-4">Deal Name</th>
              <th className="py-2.5 px-4">Account / Contact</th>
              <th className="py-2.5 px-4">Stage</th>
              <th className="py-2.5 px-4 text-right">Amount</th>
              {interfaceMode === 'complete' && (
                <>
                  <th className="py-2.5 px-4 text-right">Prob.</th>
                  <th className="py-2.5 px-4 text-right">Weighted</th>
                </>
              )}
              <th className="py-2.5 px-4">Expected Close</th>
              {interfaceMode === 'complete' && <th className="py-2.5 px-4">Priority</th>}
            </tr>
          }
          emptyState={<span className="text-slate-500">No deals match your current filters.</span>}
          renderRow={(deal) => {
            const isOpen = deal.status === 'Open';
            const dealCurr = deal.currencyCode || currency;
            const conv = convertToBaseCurrency(
              deal.value,
              dealCurr,
              deal.exchangeRateSnapshot,
              currency
            );
            return (
              <tr
                onClick={() => onSelectRecord({ kind: 'deal', id: deal.id })}
                className={`h-11 hover:bg-[#F4F7FA] transition-colors cursor-pointer ${
                  selectedIds.has(deal.id) ? 'bg-blue-50/40' : ''
                }`}
              >
                <td className="py-2.5 px-3 w-10" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(deal.id)}
                    onChange={() => {
                      setSelectedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(deal.id)) next.delete(deal.id);
                        else next.add(deal.id);
                        return next;
                      });
                    }}
                    aria-label={`Select ${deal.title}`}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                  />
                </td>
                <td className="py-2.5 px-4 font-medium text-slate-900">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate max-w-[240px]">{deal.title}</span>
                    {!isOpen && <Lock className="w-3 h-3 text-slate-400 shrink-0" />}
                  </div>
                </td>
                <td className="py-2.5 px-4 text-slate-600">
                  <span className="truncate max-w-[220px] block">
                    {[deal.companyName, deal.contactName].filter(Boolean).join(' · ') || '—'}
                  </span>
                </td>
                <td className="py-2.5 px-4" onClick={(e) => e.stopPropagation()}>
                  {isOpen ? (
                    <select
                      value={deal.stage}
                      onChange={(e) => onInlineStageChange(deal, e.target.value)}
                      aria-label={`Stage for ${deal.title}`}
                      className="h-7 px-2 text-xs border border-slate-200 rounded-md bg-white text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
                    >
                      {stages.map((s) => (
                        <option key={s.id} value={s.stage}>
                          {s.stage}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span
                      className={
                        deal.status === 'Won'
                          ? 'text-emerald-700 font-medium'
                          : 'text-red-700 font-medium'
                      }
                    >
                      {deal.stage}
                    </span>
                  )}
                </td>
                <td
                  className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900"
                  onClick={(e) => e.stopPropagation()}
                >
                  {isOpen && editingValueId === deal.id ? (
                    <input
                      type="number"
                      autoFocus
                      min={0}
                      step={getCurrencyStep(dealCurr)}
                      value={valueDraft}
                      onChange={(e) => setValueDraft(e.target.value)}
                      onBlur={() => commitValueEdit(deal)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitValueEdit(deal);
                        if (e.key === 'Escape') setEditingValueId(null);
                      }}
                      className="h-7 px-2 w-28 text-right text-xs font-mono bg-white border border-blue-500 rounded focus:outline-none"
                    />
                  ) : isOpen ? (
                    <div>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingValueId(deal.id);
                          setValueDraft(String(deal.value));
                        }}
                        title="Click to edit deal amount inline"
                        className="hover:text-blue-700 hover:underline cursor-text"
                      >
                        {formatCurrency(deal.value, dealCurr)}
                      </button>
                      {(conv.convertedFromForeign || conv.isLegacyBase) && (
                        <span className="block text-[10px] font-normal text-slate-500">
                          ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                          {conv.isLegacyBase ? ' · Legacy' : ''}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div>
                      <span>{formatCurrency(deal.value, dealCurr)}</span>
                      {(conv.convertedFromForeign || conv.isLegacyBase) && (
                        <span className="block text-[10px] font-normal text-slate-500">
                          ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                          {conv.isLegacyBase ? ' · Legacy' : ''}
                        </span>
                      )}
                    </div>
                  )}
                </td>
                {interfaceMode === 'complete' && (
                  <>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                      {deal.probability}%
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                      {formatCurrency(
                        roundCurrencyAmount((deal.value * deal.probability) / 100, dealCurr),
                        dealCurr
                      )}
                    </td>
                  </>
                )}
                <td
                  className="py-2.5 px-4 font-mono tabular-nums text-slate-600"
                  onClick={(e) => e.stopPropagation()}
                >
                  {isOpen ? (
                    <input
                      type="date"
                      value={deal.expectedCloseDate}
                      onChange={(e) => {
                        if (!e.target.value) return;
                        void actions.updateDeal(deal.id, {
                          expectedCloseDate: e.target.value,
                        });
                      }}
                      aria-label={`Expected close for ${deal.title}`}
                      className="h-7 px-2 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                    />
                  ) : (
                    formatShortDate(deal.expectedCloseDate)
                  )}
                </td>
                {interfaceMode === 'complete' && (
                  <td className="py-2.5 px-4" onClick={(e) => e.stopPropagation()}>
                    {isOpen ? (
                      <select
                        value={deal.priority}
                        onChange={(e) =>
                          actions.updateDeal(deal.id, {
                            priority: e.target.value as Deal['priority'],
                          })
                        }
                        aria-label={`Priority for ${deal.title}`}
                        className="h-7 px-2 text-xs border border-slate-200 rounded-md bg-white text-slate-700 focus:outline-none focus:border-blue-600 cursor-pointer"
                      >
                        {PRIORITIES.map((p) => (
                          <option key={p} value={p}>
                            {p}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-slate-600">{deal.priority}</span>
                    )}
                  </td>
                )}
              </tr>
            );
          }}
        />
        {deals.length > 0 && (
          <div className="px-4 py-2.5 bg-[#F4F7FA] border-t border-[rgba(15,23,42,0.08)] flex items-center justify-between text-xs text-[#64748B] font-mono tabular-nums">
            <span>{deals.length} deals in table (virtualized)</span>
            <span>Sticky header viewport</span>
          </div>
        )}
      </div>

      {confirmBulkTrashOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-[#0B1120]/45"
            onClick={() => setConfirmBulkTrashOpen(false)}
            aria-hidden="true"
          />
          <div className="studio-modal relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-md overflow-hidden flex flex-col max-h-[90vh] studio-animate-in">
            <div className="shrink-0 px-5 py-4 border-b border-[rgba(15,23,42,0.08)] flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-[#DC2626] shrink-0" />
              <h3 className="text-sm font-semibold text-[#0F172A] font-display">
                Move <span className="font-mono tabular-nums">{selectedIds.size}</span>{' '}
                {selectedIds.size === 1 ? 'Deal' : 'Deals'} to Trash?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-[#64748B]">
              Selected deals will be moved to the 30-day Recycle Bin in Settings, where they can be
              restored at any time before auto-purge.
            </div>
            <div className="shrink-0 px-5 py-3 bg-[#F4F7FA] border-t border-[rgba(15,23,42,0.08)] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmBulkTrashOpen(false)}
                className="h-8 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg bg-white cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkMoveToTrash('deal', Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setConfirmBulkTrashOpen(false);
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                Move to Trash
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
