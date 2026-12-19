import React, { useEffect, useState } from 'react';
import { AlertTriangle, Lock, RefreshCw } from 'lucide-react';
import { ExchangeRateSnapshot } from '../types/crm';
import {
  getBaselineRateToBase,
  normalizeCurrencyCode,
  roundCurrencyAmount,
  roundFxRate,
} from '../utils/currency';
import { formatCurrency } from '../utils/formatters';

interface FxSnapshotFieldProps {
  recordCurrency: string;
  workspaceBaseCurrency: string;
  amount: number;
  snapshot: ExchangeRateSnapshot | null;
  onChangeSnapshot: (next: ExchangeRateSnapshot) => void;
  rateSource?: 'live-cached' | 'offline-reference' | 'manual' | 'frozen';
  isLoadingRate?: boolean;
  onRefreshRate?: () => void;
  disabled?: boolean;
}

export const FxSnapshotField: React.FC<FxSnapshotFieldProps> = ({
  recordCurrency,
  workspaceBaseCurrency,
  amount,
  snapshot,
  onChangeSnapshot,
  rateSource = 'frozen',
  isLoadingRate = false,
  onRefreshRate,
  disabled = false,
}) => {
  const fromCode = normalizeCurrencyCode(recordCurrency, 'USD');
  const currentBase = normalizeCurrencyCode(workspaceBaseCurrency, 'USD');
  const snapshotTargetBase = snapshot?.baseCurrency
    ? normalizeCurrencyCode(snapshot.baseCurrency, currentBase)
    : currentBase;
  const isLegacyBase = Boolean(snapshot && snapshotTargetBase !== currentBase);

  const shouldRender = fromCode !== currentBase || isLegacyBase;

  const effectiveRate =
    snapshot && Number.isFinite(snapshot.rateToBase) && snapshot.rateToBase > 0
      ? snapshot.rateToBase
      : getBaselineRateToBase(fromCode, currentBase);

  const [inputValue, setInputValue] = useState(String(effectiveRate));

  useEffect(() => {
    setInputValue(String(effectiveRate));
  }, [effectiveRate, fromCode, snapshotTargetBase]);

  if (!shouldRender) return null;

  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const convertedPreview = roundCurrencyAmount(safeAmount * effectiveRate, snapshotTargetBase);

  const statusLabel =
    rateSource === 'manual'
      ? 'Manual rate override'
      : rateSource === 'live-cached'
        ? 'Pre-filled from cached FX rate'
        : rateSource === 'offline-reference'
          ? 'Offline reference rate'
          : 'Frozen saved FX snapshot';

  const handleRateInputChange = (raw: string) => {
    setInputValue(raw);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChangeSnapshot({
        rateToBase: roundFxRate(parsed),
        baseCurrency: currentBase,
        capturedAt: new Date().toISOString(),
      });
    }
  };

  return (
    <div className="studio-card-subtle p-3.5 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0F172A] dark:text-slate-100">
          <Lock className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400" />
          <span>Immutable FX Rate Snapshot</span>
        </div>
        <div className="flex items-center gap-2">
          {isLegacyBase && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 border border-amber-200 dark:border-amber-800/70 rounded">
              <AlertTriangle className="w-3 h-3" />
              Legacy Base ({snapshotTargetBase})
            </span>
          )}
          <span className="text-[11px] text-[#64748B] dark:text-slate-400">{statusLabel}</span>
        </div>
      </div>

      {isLegacyBase && (
        <p className="text-[11px] text-amber-900 dark:text-amber-200 bg-amber-50/70 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/70 rounded-lg px-2.5 py-1.5">
          This record&apos;s saved FX snapshot targets former base currency{' '}
          <span className="font-mono font-semibold">{snapshotTargetBase}</span>. Its frozen rate is
          preserved unless you click Refresh rate to re-anchor to{' '}
          <span className="font-mono font-semibold">{currentBase}</span>.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5 flex-1 min-w-[210px]">
          <span className="text-xs font-mono text-[#64748B] dark:text-slate-400 shrink-0">1 {fromCode} =</span>
          <input
            type="number"
            step="0.000001"
            min="0.000001"
            disabled={disabled}
            value={inputValue}
            onChange={(e) => handleRateInputChange(e.target.value)}
            aria-label={`Exchange rate from ${fromCode} to ${snapshotTargetBase}`}
            className="studio-input w-32 h-8 px-2.5 text-xs font-mono tabular-nums text-[#0F172A] dark:text-slate-100 disabled:bg-[#F1F5F9] dark:disabled:bg-[#0F1623]"
          />
          <span className="text-xs font-mono font-semibold text-[#0F172A] dark:text-slate-100 shrink-0">
            {isLegacyBase ? snapshotTargetBase : currentBase}
          </span>
        </div>

        {onRefreshRate && (
          <button
            type="button"
            disabled={disabled || isLoadingRate}
            onClick={onRefreshRate}
            className="studio-press h-8 px-2.5 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${isLoadingRate ? 'animate-spin' : ''}`} />
            {isLoadingRate ? 'Fetching...' : 'Refresh rate'}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64748B] dark:text-slate-400 pt-0.5">
        <span>
          Converted report equivalent:{' '}
          <strong className="font-mono text-[#0F172A] dark:text-slate-100">
            ≈ {formatCurrency(convertedPreview, snapshotTargetBase)}
          </strong>
        </span>
        {snapshot?.capturedAt && (
          <span className="font-mono">
            Captured {snapshot.capturedAt.slice(0, 10)}
          </span>
        )}
      </div>
    </div>
  );
};
