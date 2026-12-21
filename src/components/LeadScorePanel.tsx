import React from 'react';
import { Info, RefreshCw, Sparkles, TrendingDown, TrendingUp } from 'lucide-react';
import type { Contact } from '../types/crm';
import { resolveContactLeadScoreDisplay } from '../lib/leadScoring';

export function getLeadScoreTone(classification: string): {
  badgeClass: string;
  textClass: string;
  barClass: string;
} {
  switch (classification) {
    case 'Hot':
      return {
        badgeClass:
          'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
        textClass: 'text-emerald-700 dark:text-emerald-400',
        barClass: 'bg-emerald-600 dark:bg-emerald-500',
      };
    case 'Warm':
      return {
        badgeClass:
          'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800/70',
        textClass: 'text-blue-700 dark:text-blue-400',
        barClass: 'bg-blue-600 dark:bg-blue-500',
      };
    case 'Moderate':
      return {
        badgeClass:
          'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
        textClass: 'text-amber-700 dark:text-amber-400',
        barClass: 'bg-amber-500 dark:bg-amber-400',
      };
    case 'Legacy Manual':
      return {
        badgeClass:
          'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
        textClass: 'text-slate-700 dark:text-slate-300',
        barClass: 'bg-slate-500 dark:bg-slate-400',
      };
    case 'Not enough data':
      return {
        badgeClass:
          'bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700',
        textClass: 'text-slate-500 dark:text-slate-400',
        barClass: 'bg-slate-400 dark:bg-slate-500',
      };
    default:
      return {
        badgeClass:
          'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700',
        textClass: 'text-slate-600 dark:text-slate-400',
        barClass: 'bg-slate-500 dark:bg-slate-400',
      };
  }
}

export const LeadScoreCompactBadge: React.FC<{
  contact: Contact;
  onInspect?: (e: React.MouseEvent) => void;
}> = ({ contact, onInspect }) => {
  const display = resolveContactLeadScoreDisplay(contact);
  const tone = getLeadScoreTone(display.classification);

  if (display.mode === 'insufficient_data') {
    return (
      <button
        type="button"
        onClick={onInspect}
        data-testid={`lead-score-badge-${contact.id}`}
        className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 hover:border-blue-400 cursor-pointer"
        title="Not enough data — click to view missing lead info"
      >
        <span>Not enough data</span>
        <Info className="w-3 h-3 opacity-70" />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onInspect}
      data-testid={`lead-score-badge-${contact.id}`}
      className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2 py-0.5 rounded border cursor-pointer hover:opacity-90 ${tone.badgeClass}`}
      title="Click to view Lead Score breakdown"
    >
      <span className="font-mono tabular-nums">{display.totalScore}</span>
      <span className="font-medium opacity-85">{display.classification}</span>
    </button>
  );
};

interface LeadScoreBreakdownCardProps {
  contact: Contact;
  readOnly?: boolean;
  onRecalculate?: () => Promise<void> | void;
  recalculating?: boolean;
  compact?: boolean;
}

export const LeadScoreBreakdownCard: React.FC<LeadScoreBreakdownCardProps> = ({
  contact,
  readOnly = false,
  onRecalculate,
  recalculating = false,
  compact = false,
}) => {
  const display = resolveContactLeadScoreDisplay(contact);
  const tone = getLeadScoreTone(display.classification);

  const categoryRows = [
    { label: 'Contact completeness', data: display.categories.contactCompleteness },
    { label: 'Engagement', data: display.categories.engagement },
    { label: 'Sales qualification', data: display.categories.salesQualification },
    { label: 'Deal progression', data: display.categories.dealProgression },
    { label: 'Activity freshness', data: display.categories.activityFreshness },
  ];

  return (
    <div
      data-testid={`lead-score-breakdown-${contact.id}`}
      className={`rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#161F30] ${
        compact ? 'p-3 space-y-2.5' : 'p-4 space-y-3'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`text-lg font-bold font-mono tabular-nums ${tone.textClass}`}>
            {display.mode === 'insufficient_data' ? '—' : `${display.totalScore}/100`}
          </span>
          <span
            className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${tone.badgeClass}`}
          >
            {display.classification}
          </span>
        </div>

        {!readOnly && onRecalculate && (
          <button
            type="button"
            disabled={recalculating}
            data-testid={`recalculate-lead-score-${contact.id}`}
            onClick={() => void onRecalculate()}
            className="h-7 px-2.5 text-[11px] font-medium bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-slate-700 hover:border-blue-500 text-slate-700 dark:text-slate-200 rounded inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${recalculating ? 'animate-spin' : ''}`} />
            <span>
              {recalculating
                ? 'Calculating...'
                : display.mode === 'legacy_manual'
                  ? 'Calculate Score'
                  : 'Recalculate'}
            </span>
          </button>
        )}
      </div>

      {display.mode === 'legacy_manual' ? (
        <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
          Preserved as a Legacy Manual score (<span className="font-mono tabular-nums">{display.legacyManualScore}/100</span>). It will automatically switch to deterministic rule-based scoring on the next contact, deal, email, or activity update — or click Calculate Score now.
        </p>
      ) : (
        <>
          <div className="space-y-1.5">
            {categoryRows.map((row) => {
              const pct =
                row.data.max > 0
                  ? Math.max(0, Math.min(100, Math.round((row.data.score / row.data.max) * 100)))
                  : 0;
              return (
                <div key={row.label} className="space-y-0.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-600 dark:text-slate-300">{row.label}</span>
                    <span className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                      {row.data.score}/{row.data.max}
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-[width] duration-200 ${tone.barClass}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-2 pt-2 border-t border-slate-200/80 dark:border-slate-800 text-[11px]">
            {display.positiveFactors.length > 0 && (
              <div className="space-y-0.5">
                <p className="font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                  <TrendingUp className="w-3 h-3" />
                  <span>Positive factors</span>
                </p>
                <ul className="list-disc list-inside text-slate-600 dark:text-slate-300 space-y-0.5">
                  {display.positiveFactors.slice(0, 5).map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            )}

            {display.missingInfo.length > 0 && (
              <div className="space-y-0.5">
                <p className="font-semibold text-amber-700 dark:text-amber-400 flex items-center gap-1">
                  <Sparkles className="w-3 h-3" />
                  <span>Missing information</span>
                </p>
                <ul className="list-disc list-inside text-slate-600 dark:text-slate-300 space-y-0.5">
                  {display.missingInfo.slice(0, 4).map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              </div>
            )}

            {display.negativeFactors.length > 0 && (
              <div className="space-y-0.5">
                <p className="font-semibold text-rose-700 dark:text-rose-400 flex items-center gap-1">
                  <TrendingDown className="w-3 h-3" />
                  <span>Inactivity / deductions</span>
                </p>
                <ul className="list-disc list-inside text-slate-600 dark:text-slate-300 space-y-0.5">
                  {display.negativeFactors.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </>
      )}

      <p className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
        Last updated: {new Date(display.evaluatedAtIso).toLocaleString()}
      </p>
    </div>
  );
};
