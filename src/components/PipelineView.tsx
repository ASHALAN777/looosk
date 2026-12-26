import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { GripVertical, Kanban, Lock, Plus, Search, Sliders, Trash2, X } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  CurrencyCode,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  DealStage,
  FIELD_LIMITS,
  InterfaceMode,
  PRIORITIES,
  PipelineDefinition,
  PipelineStageConfig,
  SavedCustomView,
  TeamMember,
} from '../types/crm';
import { convertToBaseCurrency, roundCurrencyAmount } from '../utils/currency';
import {
  formatCompactCurrency,
  formatCurrency,
  formatShortDate,
  generateRecordId,
  isOverdue,
} from '../utils/formatters';
import { canReopenDeal, resolveReopenStage } from '../lib/dealLockSecurity';
import { SelectedRecord } from './RecordDetailDrawer';
import { AccessibleDialog } from './AccessibleDialog';
import { ReopenDealModal } from './ReopenDealModal';
import { SavedViewsBar } from './SavedViewsBar';
import { SectionHeader } from './SectionHeader';
import { lazyWithRetry } from '../utils/lazyWithRetry';

const DealsTableView = lazyWithRetry(() =>
  import('./DealsTableView').then((m) => ({ default: m.DealsTableView }))
);

interface PipelineViewProps {
  deals: Deal[];
  pipelines?: PipelineDefinition[];
  savedViews?: SavedCustomView[];
  teamMembers?: TeamMember[];
  interfaceMode?: InterfaceMode;
  currency: CurrencyCode;
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onNewDeal: (pipelineId: string) => void;
  currentUid?: string;
  isCompanyAdmin?: boolean;
  canManageDeals?: boolean;
  canManageSalesPipeline?: boolean;
}

export const PipelineView: React.FC<PipelineViewProps> = ({
  deals,
  pipelines = DEFAULT_PIPELINES,
  savedViews = [],
  teamMembers = [],
  interfaceMode = 'complete',
  currency,
  actions,
  onSelectRecord,
  onNewDeal,
  currentUid = 'local',
  isCompanyAdmin = false,
  canManageDeals = true,
  canManageSalesPipeline = true,
}) => {
  const [activePipelineId, setActivePipelineId] = useState<string>(
    pipelines[0]?.id || 'pipe_sales'
  );
  const [addingPipeline, setAddingPipeline] = useState(false);
  const [newPipelineName, setNewPipelineName] = useState('');
  const [pendingReopenDeal, setPendingReopenDeal] = useState<Deal | null>(null);

  useEffect(() => {
    if (!pipelines.some((p) => p.id === activePipelineId) && pipelines[0]) {
      setActivePipelineId(pipelines[0].id);
    }
  }, [pipelines, activePipelineId]);

  const activePipeline = useMemo(
    () => pipelines.find((p) => p.id === activePipelineId) || pipelines[0],
    [pipelines, activePipelineId]
  );
  const stages = activePipeline?.stages || DEFAULT_PIPELINE_STAGES;

  const [viewMode, setViewMode] = useState<'board' | 'table'>('board');
  const [searchQuery, setSearchQuery] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<string>('All');
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [draggedDealId, setDraggedDealId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<DealStage | null>(null);
  const [pendingLostDeal, setPendingLostDeal] = useState<{
    id: string;
    title: string;
    targetStage: string;
  } | null>(null);
  const [lostReason, setLostReason] = useState('');

  // Stage Architect (drag-and-drop stage editor)
  const [editingStages, setEditingStages] = useState(false);
  const [draftStages, setDraftStages] = useState<PipelineStageConfig[]>(stages);
  const [draggedStageIdx, setDraggedStageIdx] = useState<number | null>(null);
  const [newStageName, setNewStageName] = useState('');
  const [newStageProb, setNewStageProb] = useState('50');
  const [savingStages, setSavingStages] = useState(false);
  const [laneLimits, setLaneLimits] = useState<Record<string, number>>({});

  const handleInlineStageChange = async (deal: Deal, nextStageName: string) => {
    if (!canManageDeals || deal.status !== 'Open' || deal.stage === nextStageName) return;
    const targetCfg = stages.find((s) => s.stage === nextStageName);
    if (targetCfg?.kind === 'lost') {
      setPendingLostDeal({
        id: deal.id,
        title: deal.title,
        targetStage: nextStageName,
      });
      setLostReason('');
      return;
    }
    await actions.moveDealStage(deal.id, nextStageName);
  };

  const openStageEditor = () => {
    if (!canManageSalesPipeline) return;
    setDraftStages(stages.map((s) => ({ ...s })));
    setEditingStages(true);
  };

  const pipelineDeals = useMemo(() => {
    const primaryId = pipelines[0]?.id || 'pipe_sales';
    return deals.filter((d) => (d.pipelineId || primaryId) === activePipeline?.id);
  }, [deals, pipelines, activePipeline]);

  const filteredDeals = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return pipelineDeals.filter((d) => {
      if (priorityFilter !== 'All' && d.priority !== priorityFilter) return false;
      if (q && !`${d.title} ${d.companyName} ${d.contactName}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [pipelineDeals, searchQuery, priorityFilter]);

  const summary = useMemo(() => {
    const toBase = (d: Deal) =>
      convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount;
    const open = filteredDeals.filter((d) => d.status === 'Open');
    const total = roundCurrencyAmount(
      open.reduce((s, d) => s + toBase(d), 0),
      currency
    );
    const weighted = roundCurrencyAmount(
      open.reduce((s, d) => s + (toBase(d) * d.probability) / 100, 0),
      currency
    );
    const won = roundCurrencyAmount(
      filteredDeals.filter((d) => d.status === 'Won').reduce((s, d) => s + toBase(d), 0),
      currency
    );
    return { openCount: open.length, total, weighted, won };
  }, [filteredDeals, currency]);

  const handleDropOnStage = async (targetStageConfig: PipelineStageConfig) => {
    setDragOverStage(null);
    if (!canManageDeals || !draggedDealId) {
      setDraggedDealId(null);
      return;
    }
    const deal = deals.find((d) => d.id === draggedDealId);
    setDraggedDealId(null);
    if (!deal || deal.status !== 'Open' || deal.stage === targetStageConfig.stage) return;

    if (targetStageConfig.kind === 'lost') {
      setPendingLostDeal({
        id: deal.id,
        title: deal.title,
        targetStage: targetStageConfig.stage,
      });
      setLostReason('');
      return;
    }
    await actions.moveDealStage(deal.id, targetStageConfig.stage);
  };

  const confirmLostMove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingLostDeal) return;
    await actions.moveDealStage(
      pendingLostDeal.id,
      pendingLostDeal.targetStage,
      lostReason.trim() || 'Closed lost'
    );
    setPendingLostDeal(null);
    setLostReason('');
  };

  const handleStageReorder = (targetIdx: number) => {
    if (draggedStageIdx === null || draggedStageIdx === targetIdx) {
      setDraggedStageIdx(null);
      return;
    }
    const next = [...draftStages];
    const [moved] = next.splice(draggedStageIdx, 1);
    next.splice(targetIdx, 0, moved);
    setDraftStages(next);
    setDraggedStageIdx(null);
  };

  const handleAddDraftStage = () => {
    const cleanName = newStageName.trim();
    if (!cleanName || draftStages.length >= 15) return;
    if (draftStages.some((s) => s.stage.toLowerCase() === cleanName.toLowerCase())) return;
    const insertAt = Math.max(
      0,
      draftStages.findIndex((s) => s.kind !== 'open')
    );
    const nextStage: PipelineStageConfig = {
      id: generateRecordId('stg'),
      stage: cleanName,
      defaultProbability: Math.max(0, Math.min(100, Number(newStageProb) || 50)),
      kind: 'open',
    };
    const next = [...draftStages];
    if (insertAt === -1) next.push(nextStage);
    else next.splice(insertAt, 0, nextStage);
    setDraftStages(next);
    setNewStageName('');
  };

  const handleSaveStages = async () => {
    if (!canManageSalesPipeline) return;
    setSavingStages(true);
    try {
      await actions.updateCustomStages(draftStages, activePipeline?.id);
      setEditingStages(false);
    } finally {
      setSavingStages(false);
    }
  };

  const handleCreatePipeline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageSalesPipeline || !newPipelineName.trim() || pipelines.length >= 8) return;
    const newId = generateRecordId('pipe');
    const created: PipelineDefinition = {
      id: newId,
      name: newPipelineName.trim(),
      stages: [
        { id: generateRecordId('stg'), stage: 'Intake', defaultProbability: 20, kind: 'open' },
        { id: generateRecordId('stg'), stage: 'In Progress', defaultProbability: 55, kind: 'open' },
        { id: generateRecordId('stg'), stage: 'Review', defaultProbability: 85, kind: 'open' },
        { id: generateRecordId('stg'), stage: 'Completed', defaultProbability: 100, kind: 'won' },
        { id: generateRecordId('stg'), stage: 'Cancelled', defaultProbability: 0, kind: 'lost' },
      ],
    };
    await actions.updatePipelines([...pipelines, created]);
    setActivePipelineId(newId);
    setNewPipelineName('');
    setAddingPipeline(false);
  };

  return (
    <div className="space-y-4">
      <SectionHeader
        flushTop
        icon={Kanban}
        title="Deals & Pipeline"
        subtitle="Move opportunities across stages, inspect deal values, and keep closing momentum"
      />
      {/* Multi-Pipeline Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {pipelines.map((pipe) => {
            const count = deals.filter(
              (d) => (d.pipelineId || pipelines[0]?.id) === pipe.id && d.status === 'Open'
            ).length;
            const active = pipe.id === activePipeline?.id;
            return (
              <button
                key={pipe.id}
                type="button"
                onClick={() => {
                  setActivePipelineId(pipe.id);
                  setEditingStages(false);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-500'
                    : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700'
                }`}
              >
                <span>{pipe.name}</span>
                <span
                  className={`font-mono tabular-nums ${
                    active ? 'text-slate-300 dark:text-blue-100' : 'text-slate-400 dark:text-slate-400'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}

          {interfaceMode === 'complete' && !addingPipeline && pipelines.length < 8 && (
            <button
              type="button"
              disabled={!canManageSalesPipeline}
              title={!canManageSalesPipeline ? 'Permission required: Manage Sales Pipeline' : undefined}
              onClick={() => canManageSalesPipeline && setAddingPipeline(true)}
              className="px-2.5 py-1.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-blue-700/70 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Pipeline</span>
            </button>
          )}
        </div>

        {addingPipeline && canManageSalesPipeline && (
          <form onSubmit={handleCreatePipeline} className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <input
              type="text"
              autoFocus
              required
              placeholder="Pipeline name (e.g. Renewals)..."
              value={newPipelineName}
              onChange={(e) => setNewPipelineName(e.target.value)}
              className="h-8 px-2.5 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg w-full sm:w-48 focus:outline-none focus:border-blue-600"
            />
            <button
              type="submit"
              className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => setAddingPipeline(false)}
              className="h-8 px-2 text-xs text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
            >
              Cancel
            </button>
          </form>
        )}
      </div>

      {/* Toolbar */}
      <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-3 sm:p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-4 sm:gap-5 text-sm shrink-0">
          <div>
            <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant block font-label whitespace-nowrap">Open Pipeline</span>
            <span className="font-bold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums whitespace-nowrap">
              {formatCurrency(summary.total, currency)}
            </span>
          </div>
          {interfaceMode === 'complete' && (
            <>
              <div className="h-7 w-px bg-light-outline-variant dark:bg-dark-outline-variant hidden sm:block" />
              <div>
                <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant block font-label whitespace-nowrap">Weighted Forecast</span>
                <span className="font-semibold text-light-primary dark:text-dark-primary font-mono tabular-nums whitespace-nowrap">
                  {formatCurrency(summary.weighted, currency)}
                </span>
              </div>
            </>
          )}
          <div className="h-7 w-px bg-light-outline-variant dark:bg-dark-outline-variant hidden sm:block" />
          <div>
            <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant block font-label whitespace-nowrap">Closed Won</span>
            <span className="font-semibold text-emerald font-mono tabular-nums whitespace-nowrap">
              {formatCurrency(summary.won, currency)}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 sm:flex-initial min-w-[150px]">
            <Search className="w-4 h-4 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter deals..."
              className="h-8 sm:h-9 pl-8 pr-3 text-xs sm:text-sm bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant/60 dark:placeholder:text-dark-on-surface-variant/60 focus:outline-none focus:bg-light-surface-container-lowest dark:focus:bg-dark-surface-container-lowest focus:border-blue-500 w-full sm:w-40"
            />
          </div>

          {interfaceMode === 'complete' && (
            <select
              value={priorityFilter}
              onChange={(e) => {
                setPriorityFilter(e.target.value);
                setActiveViewId(null);
              }}
              aria-label="Filter by priority"
              className="h-8 sm:h-9 px-3 text-xs sm:text-sm bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface rounded-md focus:outline-none focus:border-blue-500"
            >
              <option value="All">All Priorities</option>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p} Priority
                </option>
              ))}
            </select>
          )}

          <div className="flex items-center gap-1 p-0.5 sm:p-1 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md">
            <button
              type="button"
              onClick={() => setViewMode('board')}
              className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                viewMode === 'board'
                  ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface shadow-xs border border-light-outline-variant dark:border-dark-outline-variant'
                  : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
              }`}
            >
              Board
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                viewMode === 'table'
                  ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface shadow-xs border border-light-outline-variant dark:border-dark-outline-variant'
                  : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
              }`}
            >
              Table
            </button>
          </div>

          {interfaceMode === 'complete' && (
            <button
              type="button"
              disabled={!canManageSalesPipeline}
              title={!canManageSalesPipeline ? 'Permission required: Manage Sales Pipeline' : undefined}
              onClick={openStageEditor}
              className="h-8 sm:h-9 px-3 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Sliders className="w-3.5 h-3.5" />
              <span>Customize Stages</span>
            </button>
          )}

          <button
            type="button"
            disabled={!canManageDeals}
            title={!canManageDeals ? 'Permission required: Manage Deals' : undefined}
            onClick={() => canManageDeals && onNewDeal(activePipeline?.id || 'pipe_sales')}
            className="h-8 sm:h-9 px-3.5 bg-light-primary dark:bg-dark-primary hover:brightness-110 text-light-on-primary dark:text-dark-on-primary text-xs font-medium rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" />
            <span>Add Deal</span>
          </button>
        </div>
      </div>

      {/* Inline Drag-and-Drop Stage Architect */}
      {editingStages && interfaceMode === 'complete' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                Customize Pipeline Stages (Drag &amp; Drop to Reorder)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Rename stages, set default forecast probabilities, or add custom steps to match your sales process.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setEditingStages(false)}
              className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-md cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-2">
            {draftStages.map((s, idx) => {
              const inUse = deals.some((d) => d.stage === s.stage);
              return (
                <div
                  key={s.id}
                  draggable
                  onDragStart={() => setDraggedStageIdx(idx)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => handleStageReorder(idx)}
                  className="flex flex-wrap items-center gap-2.5 p-2.5 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg"
                >
                  <GripVertical className="w-4 h-4 text-slate-400 cursor-grab shrink-0" />
                  <input
                    type="text"
                    value={s.stage}
                    maxLength={80}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraftStages((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, stage: val } : item))
                      );
                    }}
                    className="flex-1 min-w-[160px] h-8 px-2.5 text-xs font-medium bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md"
                  />
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-slate-500 dark:text-slate-400">Prob %</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={s.defaultProbability}
                      onChange={(e) => {
                        const prob = Math.max(0, Math.min(100, Number(e.target.value) || 0));
                        setDraftStages((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, defaultProbability: prob } : item
                          )
                        );
                      }}
                      className="w-16 h-8 px-2 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md"
                    />
                  </div>
                  <select
                    value={s.kind}
                    onChange={(e) => {
                      const kind = e.target.value as PipelineStageConfig['kind'];
                      setDraftStages((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, kind } : item))
                      );
                    }}
                    className="h-8 px-2 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md"
                  >
                    <option value="open">Open Stage</option>
                    <option value="won">Closed Won</option>
                    <option value="lost">Closed Lost</option>
                  </select>
                  <button
                    type="button"
                    disabled={inUse || draftStages.length <= 2}
                    onClick={() => setDraftStages((prev) => prev.filter((_, i) => i !== idx))}
                    title={inUse ? 'Cannot delete stage with active deals' : 'Remove stage'}
                    className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-rose-400 disabled:opacity-30 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
              <input
                type="text"
                value={newStageName}
                onChange={(e) => setNewStageName(e.target.value)}
                placeholder="New stage name..."
                maxLength={80}
                className="h-8 px-2.5 text-xs bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-md w-full sm:w-44 focus:outline-none focus:bg-white dark:focus:bg-slate-900 focus:border-blue-600"
              />
              <input
                type="number"
                min={0}
                max={100}
                value={newStageProb}
                onChange={(e) => setNewStageProb(e.target.value)}
                className="w-16 h-8 px-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-md"
              />
              <button
                type="button"
                onClick={handleAddDraftStage}
                className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Stage</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setEditingStages(false)}
                className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingStages}
                onClick={handleSaveStages}
                className="h-8 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-md cursor-pointer"
              >
                {savingStages ? 'Saving...' : 'Save Stages'}
              </button>
            </div>
          </div>
        </div>
      )}

      <SavedViewsBar
        entity="deals"
        savedViews={savedViews}
        activeViewId={activeViewId}
        hasActiveFilters={priorityFilter !== 'All' || Boolean(searchQuery.trim())}
        onSelectView={(view) => {
          if (!view) {
            setActiveViewId(null);
            setPriorityFilter('All');
            setSearchQuery('');
            return;
          }
          setActiveViewId(view.id);
          setPriorityFilter(view.stageFilter || 'All');
          setSearchQuery(view.searchQuery || '');
        }}
        onSaveView={async (name) => {
          const newView: SavedCustomView = {
            id: generateRecordId('view'),
            entity: 'deals',
            name,
            searchQuery,
            stageFilter: priorityFilter,
            pinned: true,
          };
          const nextViews = [
            ...savedViews.filter(
              (v) => !(v.entity === 'deals' && v.name.toLowerCase() === name.toLowerCase())
            ),
            newView,
          ];
          await actions.updateSavedViews(nextViews);
          setActiveViewId(newView.id);
        }}
        onDeleteView={async (id) => {
          await actions.updateSavedViews(savedViews.filter((v) => v.id !== id));
          if (activeViewId === id) setActiveViewId(null);
        }}
      />

      {/* Kanban Board */}
      {viewMode === 'board' ? (
        <div className="w-full max-w-full overflow-x-auto pb-2">
          <div className={`flex gap-2.5 ${stages.length <= 5 ? 'min-w-max xl:min-w-0 xl:w-full' : 'min-w-max'}`}>
            {stages.map((stageMeta) => {
              const stageDeals = filteredDeals.filter((d) => d.stage === stageMeta.stage);
              const stageSum = roundCurrencyAmount(
                stageDeals.reduce(
                  (acc, d) =>
                    acc +
                    convertToBaseCurrency(
                      d.value,
                      d.currencyCode,
                      d.exchangeRateSnapshot,
                      currency
                    ).baseAmount,
                  0
                ),
                currency
              );
              const isDropTarget = dragOverStage === stageMeta.stage;

              return (
                <div
                  key={stageMeta.id}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragOverStage !== stageMeta.stage) setDragOverStage(stageMeta.stage);
                  }}
                  onDragLeave={() => setDragOverStage(null)}
                  onDrop={() => handleDropOnStage(stageMeta)}
                  className={`${
                    stages.length <= 5
                      ? 'w-[240px] shrink-0 xl:w-auto xl:flex-1 xl:min-w-[195px] xl:shrink'
                      : 'w-[240px] shrink-0'
                  } bg-light-surface-container-low dark:bg-dark-surface-container-low border rounded-md p-3 flex flex-col min-h-[540px] transition-colors ${
                    isDropTarget
                      ? 'border-light-primary dark:border-dark-primary bg-light-primary-container/20 dark:bg-dark-primary-container/20'
                      : 'border-light-outline-variant dark:border-dark-outline-variant'
                  }`}
                >
                  <div className="pb-2.5 mb-2.5 border-b border-light-outline-variant dark:border-dark-outline-variant">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface font-headline truncate">
                        {stageMeta.stage}
                      </h3>
                      <span className="text-xs font-mono tabular-nums text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">
                        {stageDeals.length}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-mono tabular-nums">
                      <span>{formatCompactCurrency(stageSum, currency)}</span>
                      {interfaceMode === 'complete' && (
                        <span>{stageMeta.defaultProbability}%</span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2 flex-1">
                    {stageDeals.length === 0 ? (
                      <div className="py-8 text-center text-xs text-light-on-surface-variant/60 dark:text-dark-on-surface-variant/60 font-body">
                        Drop deal here
                      </div>
                    ) : (
                      <>
                        {stageDeals.slice(0, laneLimits[stageMeta.id] || 40).map((deal) => {
                          const isLocked = deal.status !== 'Open';
                          const closeOverdue =
                            deal.status === 'Open' && isOverdue(deal.expectedCloseDate);
                          const dealCurr = deal.currencyCode || currency;
                          const conv = convertToBaseCurrency(
                            deal.value,
                            dealCurr,
                            deal.exchangeRateSnapshot,
                            currency
                          );
                          return (
                            <div
                              key={deal.id}
                              draggable={!isLocked && canManageDeals}
                              onDragStart={() => {
                                if (canManageDeals) setDraggedDealId(deal.id);
                              }}
                              onDragEnd={() => {
                                setDraggedDealId(null);
                                setDragOverStage(null);
                              }}
                              onClick={() => onSelectRecord({ kind: 'deal', id: deal.id })}
                              className={`bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary rounded-md p-3 transition-colors cursor-pointer ${
                                draggedDealId === deal.id ? 'opacity-50' : ''
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <p className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface font-headline leading-snug line-clamp-2">
                                  {deal.title}
                                </p>
                                {isLocked &&
                                  (canManageDeals && canReopenDeal({ uid: currentUid, isCompanyAdmin }, deal) ? (
                                    <button
                                      type="button"
                                      data-testid={`reopen-deal-lock-${deal.id}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setPendingReopenDeal(deal);
                                      }}
                                      title="Closed — click to reopen deal"
                                      aria-label={`Reopen locked deal ${deal.title}`}
                                      className="p-1 -m-1 rounded text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-primary dark:hover:text-dark-primary hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low shrink-0 cursor-pointer transition-colors"
                                    >
                                      <Lock className="w-3.5 h-3.5" />
                                    </button>
                                  ) : (
                                    <Lock
                                      className="w-3.5 h-3.5 text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0 mt-0.5"
                                      aria-label={`Locked ${deal.status}`}
                                    />
                                  ))}
                              </div>

                              <p className="mt-1 text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant font-body truncate">
                                {deal.companyName || deal.contactName || 'Unassigned account'}
                              </p>

                              <div className="mt-2.5 pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                  <span className="text-xs font-bold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums block">
                                    {formatCurrency(deal.value, dealCurr)}
                                  </span>
                                  {(conv.convertedFromForeign || conv.isLegacyBase) && (
                                    <span className="text-[10px] text-light-on-surface-variant dark:text-dark-on-surface-variant font-mono tabular-nums block">
                                      ≈ {formatCompactCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                                      {conv.isLegacyBase ? ' · Legacy' : ''}
                                    </span>
                                  )}
                                </div>
                                <span
                                  className={`text-[11px] font-mono tabular-nums shrink-0 ${
                                    closeOverdue ? 'text-light-on-error-container dark:text-dark-on-error-container font-medium' : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
                                  }`}
                                >
                                  {formatShortDate(deal.expectedCloseDate)}
                                </span>
                              </div>

                              {interfaceMode === 'complete' && (
                                <div className="mt-1.5 flex items-center justify-between text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                                  <span
                                    className={
                                      deal.priority === 'High'
                                        ? 'text-amber-text dark:text-amber-dark-text font-medium'
                                        : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
                                    }
                                  >
                                    {deal.priority} priority
                                  </span>
                                  <span className="truncate max-w-[90px]">{deal.source}</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {stageDeals.length > (laneLimits[stageMeta.id] || 40) && (
                          <button
                            type="button"
                            onClick={() =>
                              setLaneLimits((prev) => ({
                                ...prev,
                                [stageMeta.id]: (prev[stageMeta.id] || 40) + 40,
                              }))
                            }
                            className="w-full py-2 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                          >
                            Show {Math.min(40, stageDeals.length - (laneLimits[stageMeta.id] || 40))} more deals
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <Suspense
          fallback={
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl h-72 p-4" />
          }
        >
          <DealsTableView
            deals={filteredDeals}
            stages={stages}
            teamMembers={teamMembers}
            interfaceMode={interfaceMode}
            currency={currency}
            actions={actions}
            resetScrollKey={`${activePipeline?.id || ''}:${searchQuery}:${priorityFilter}`}
            onSelectRecord={onSelectRecord}
            onInlineStageChange={handleInlineStageChange}
            currentUid={currentUid}
            isCompanyAdmin={isCompanyAdmin}
            canManageDeals={canManageDeals}
            onRequestReopenDeal={(d) => canManageDeals && setPendingReopenDeal(d)}
          />
        </Suspense>
      )}

      {/* Closed Lost Reason Prompt */}
      {pendingLostDeal && (
        <AccessibleDialog
          onClose={() => setPendingLostDeal(null)}
          ariaLabelledBy="pipeline-lost-modal-title"
          panelClassName="relative z-10 w-full max-w-md bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        >
          <form onSubmit={confirmLostMove} className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <h3 id="pipeline-lost-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                Mark Deal {pendingLostDeal.targetStage}
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Recording a loss reason for{' '}
                <span className="font-medium text-slate-900 dark:text-slate-100">{pendingLostDeal.title}</span> improves
                win/loss reporting and locks the outcome.
              </p>
              <input
                type="text"
                aria-label="Lost reason"
                autoFocus
                maxLength={FIELD_LIMITS.lostReason}
                value={lostReason}
                onChange={(e) => setLostReason(e.target.value)}
                placeholder="e.g. Budget deferred to Q1, selected incumbent..."
                className="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setPendingLostDeal(null)}
                className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="h-9 px-4 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer"
              >
                Confirm {pendingLostDeal.targetStage}
              </button>
            </div>
          </form>
        </AccessibleDialog>
      )}

      <ReopenDealModal
        deal={pendingReopenDeal}
        targetStageLabel={
          pendingReopenDeal
            ? resolveReopenStage(pendingReopenDeal, pipelines)?.stage ?? null
            : null
        }
        onConfirm={async () => {
          if (!pendingReopenDeal) return;
          await actions.reopenDeal(pendingReopenDeal.id);
        }}
        onClose={() => setPendingReopenDeal(null)}
      />
    </div>
  );
};
