import React, { useMemo, useState } from 'react';
import { BarChart3, CheckCircle2, Info, Sparkles } from 'lucide-react';
import {
  HistoricalDealTarget,
  analyzeHistoricalDealIntelligence,
} from '../lib/historicalDealIntelligence';
import { UserAccessContext } from '../lib/rbac';
import { Company, CurrencyCode, Deal } from '../types/crm';

interface HistoricalDealIntelligencePanelProps {
  target: HistoricalDealTarget;
  deals: Deal[];
  companies: Company[];
  defaultCurrency: CurrencyCode;
  accessContext: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
  creditBalanceLabel?: string;
  aiInsightText?: string | null;
  aiBusy?: boolean;
  onRequestAiInsight?: (sanitizedContext: string) => void;
  onConfirmSuggestedAction?: (actionLabel: string, detail: string) => void;
  compact?: boolean;
}

export const HistoricalDealIntelligencePanel: React.FC<HistoricalDealIntelligencePanelProps> = ({
  target,
  deals,
  companies,
  defaultCurrency,
  accessContext,
  staffVisibilityMode,
  creditBalanceLabel,
  aiInsightText,
  aiBusy = false,
  onRequestAiInsight,
  onConfirmSuggestedAction,
  compact = false,
}) => {
  const [confirmingAi, setConfirmingAi] = useState(false);

  const result = useMemo(
    () =>
      analyzeHistoricalDealIntelligence({
        target,
        deals,
        companies,
        defaultCurrency,
        accessContext,
        staffVisibilityMode,
      }),
    [target, deals, companies, defaultCurrency, accessContext, staffVisibilityMode]
  );

  const tierTone =
    result.sampleTier === 'none'
      ? 'bg-[#F4F7FA] dark:bg-[#161F30] text-[#64748B] dark:text-[#94A3B8]'
      : result.sampleTier === 'anecdotal'
        ? 'bg-[#FFFBEB] dark:bg-[#451A03] text-[#B45309] dark:text-[#FCD34D]'
        : result.sampleTier === 'preliminary'
          ? 'bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD]'
          : 'bg-[#ECFDF5] dark:bg-[#064E3B] text-[#059669] dark:text-[#6EE7B7]';

  return (
    <div
      className={`studio-card ${compact ? 'p-3.5 space-y-3' : 'p-4 space-y-4'}`}
      data-testid="historical-deal-intelligence-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
          <h4 className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
            Historical Deal Intelligence
          </h4>
        </div>
        <span className={`px-2 py-0.5 studio-tag text-[11px] font-medium ${tierTone}`}>
          {result.sampleClassification}
        </span>
      </div>

      {/* Section 1: Verified Historical Facts (0 credits) */}
      <div className="space-y-1.5">
        <p className="text-[11px] uppercase tracking-wider font-semibold text-[#64748B] dark:text-[#94A3B8]">
          1. Verified Historical Facts · 0 credits
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {result.verifiedFacts.map((fact) => (
            <div key={fact.label} className="studio-card-subtle p-2.5">
              <p className="text-[10px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                {fact.label}
              </p>
              <p className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] mt-0.5 font-mono tabular-nums">
                {fact.value}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Section 2: Calculated Comparative Statistics (0 credits) */}
      <div className="space-y-1.5">
        <p className="text-[11px] uppercase tracking-wider font-semibold text-[#64748B] dark:text-[#94A3B8]">
          2. Calculated Comparative Statistics · 0 credits
        </p>
        <div className="space-y-1.5">
          {result.comparativeStats.map((stat) => (
            <div
              key={stat.label}
              className="studio-card-subtle px-3 py-2 flex flex-wrap items-center justify-between gap-2"
            >
              <div>
                <p className="text-xs font-medium text-slate-900 dark:text-[#F8FAFC]">
                  {stat.label}
                </p>
                {stat.note && (
                  <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">{stat.note}</p>
                )}
              </div>
              <span className="text-xs font-mono tabular-nums font-semibold text-slate-900 dark:text-[#F8FAFC]">
                {stat.value}
              </span>
            </div>
          ))}
        </div>
        {result.excludedFactors.length > 0 && (
          <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8] flex items-start gap-1.5">
            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>Excluded factors (never imputed): {result.excludedFactors.join(', ')}</span>
          </p>
        )}
      </div>

      {/* Section 3: AI Interpretation & Strategy (1 credit, explicit confirmation) */}
      <div className="space-y-1.5">
        <p className="text-[11px] uppercase tracking-wider font-semibold text-[#64748B] dark:text-[#94A3B8]">
          3. AI Interpretation & Strategy · 1 credit (Optional)
        </p>
        {aiInsightText ? (
          <div className="studio-card-subtle p-3 text-xs text-slate-800 dark:text-[#F8FAFC] whitespace-pre-wrap leading-relaxed">
            {aiInsightText}
          </div>
        ) : onRequestAiInsight ? (
          confirmingAi ? (
            <div className="studio-card-subtle p-3 space-y-2 border border-[#2563EB]/30">
              <p className="text-xs text-slate-800 dark:text-[#F8FAFC]">
                Generate narrative strategy from this minimized historical summary for{' '}
                <strong>1 AI request</strong>
                {creditBalanceLabel ? ` (${creditBalanceLabel})` : ''}? No full workspace data or credentials are sent.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={aiBusy}
                  onClick={() => {
                    setConfirmingAi(false);
                    onRequestAiInsight(result.sanitizedAiContext);
                  }}
                  className="h-8 px-3 studio-btn bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  Confirm & Use 1 Credit
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingAi(false)}
                  className="h-8 px-3 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-xs font-medium text-[#64748B] dark:text-[#94A3B8] cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={aiBusy}
              onClick={() => setConfirmingAi(true)}
              className="h-8 px-3 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] text-xs font-medium text-[#2563EB] dark:text-[#93C5FD] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Generate AI Strategy (1 credit)</span>
            </button>
          )
        ) : (
          <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
            Open in Veylo AI Workspace to request an optional 1-credit narrative interpretation.
          </p>
        )}
      </div>

      {/* Section 4: Suggested Next Actions (explicit confirmation before CRM write) */}
      <div className="space-y-1.5">
        <p className="text-[11px] uppercase tracking-wider font-semibold text-[#64748B] dark:text-[#94A3B8]">
          4. Suggested Next Actions (Confirmation Required)
        </p>
        <div className="space-y-1.5">
          {result.suggestedNextActions.map((act) => (
            <div
              key={act.id}
              className="studio-card-subtle px-3 py-2 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-900 dark:text-[#F8FAFC]">
                  {act.label}
                </p>
                <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">{act.detail}</p>
              </div>
              {onConfirmSuggestedAction && (
                <button
                  type="button"
                  onClick={() => onConfirmSuggestedAction(act.label, act.detail)}
                  className="h-7 px-2.5 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-[11px] font-semibold text-slate-800 dark:text-[#F8FAFC] hover:bg-[#EFF6FF] dark:hover:bg-[#172554] inline-flex items-center gap-1 cursor-pointer shrink-0"
                >
                  <CheckCircle2 className="w-3 h-3 text-[#059669] dark:text-[#10B981]" />
                  <span>Apply</span>
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
