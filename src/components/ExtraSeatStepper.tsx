import React, { useEffect, useState } from 'react';
import { CreditCard, Minus, Plus, RotateCcw } from 'lucide-react';
import {
  BillingTierId,
  EntitlementBillingCategory,
  ExtraSeatBillingCycle,
  ExtraSeatsBreakdown,
  MAX_EXTRA_SEATS,
  calculateExtraSeatsBreakdown,
  seatCycleToBillingCategory,
} from '../lib/billingPlans';
import { requestDodoCheckoutSession } from '../lib/clientCheckout';
import { auth } from '../lib/firebase';

export interface ExtraSeatStepperProps {
  value: number;
  min?: number;
  max?: number;
  billingCycle: ExtraSeatBillingCycle;
  disabled?: boolean;
  showResetZero?: boolean;
  presetLabels?: { one: string; five: string; ten: string };
  testIdPrefix: string;
  onChange: (nextSeats: number) => void;
  // Direct checkout support using Firebase ID token
  onCheckout?: (seats: number) => Promise<void> | void;
  onStartCheckout?: (params: {
    tier?: BillingTierId;
    addonType?: 'plan' | 'extra_seats';
    extraSeats?: number;
    extraSeatPackCount?: 0 | 1 | 5 | 10;
    billingCycle?: ExtraSeatBillingCycle;
    billingCategory?: EntitlementBillingCategory;
    overrideCurrentPass?: boolean;
    targetEntitlementId?: string;
  }) => Promise<void>;
  workspaceId?: string;
  planTier?: BillingTierId;
  targetEntitlementId?: string;
  showCheckoutButton?: boolean;
  checkoutButtonText?: string;
  isCheckingOut?: boolean;
}

export function ExtraSeatStepper({
  value,
  min = 0,
  max = MAX_EXTRA_SEATS,
  billingCycle,
  disabled = false,
  showResetZero = false,
  presetLabels = { one: '+1 Seat', five: '+5 Seats', ten: '+10 Seats' },
  testIdPrefix,
  onChange,
  onCheckout,
  onStartCheckout,
  workspaceId,
  planTier,
  targetEntitlementId,
  showCheckoutButton = false,
  checkoutButtonText,
  isCheckingOut = false,
}: ExtraSeatStepperProps) {
  const clampedValue = Math.max(min, Math.min(max, Math.floor(Number(value) || 0)));
  const [inputDraft, setInputDraft] = useState(String(clampedValue));
  const [internalCheckoutLoading, setInternalCheckoutLoading] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  const effectiveCheckingOut = isCheckingOut || internalCheckoutLoading;

  useEffect(() => {
    setInputDraft(String(clampedValue));
  }, [clampedValue]);

  const breakdown: ExtraSeatsBreakdown = calculateExtraSeatsBreakdown(
    clampedValue,
    billingCycle
  );

  const commitSeats = (raw: number) => {
    const next = Math.max(min, Math.min(max, Math.floor(Number.isFinite(raw) ? raw : min)));
    setInputDraft(String(next));
    onChange(next);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const digitsOnly = e.target.value.replace(/[^\d]/g, '').slice(0, 4);
    setInputDraft(digitsOnly);
    if (!digitsOnly) return;
    const parsed = Number(digitsOnly);
    if (Number.isFinite(parsed)) {
      const clamped = Math.max(min, Math.min(max, Math.floor(parsed)));
      onChange(clamped);
    }
  };

  const handleInputBlur = () => {
    if (!inputDraft.trim()) {
      commitSeats(min);
      return;
    }
    commitSeats(Number(inputDraft));
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      commitSeats(clampedValue + 1);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      commitSeats(clampedValue - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      handleInputBlur();
    }
  };

  const handleAdditivePreset = (delta: number) => {
    if (disabled) return;
    commitSeats(clampedValue + delta);
  };

  const handleDirectCheckout = async () => {
    if (disabled || effectiveCheckingOut || clampedValue < 1) return;
    setCheckoutError(null);
    setInternalCheckoutLoading(true);
    const resolvedCategory = seatCycleToBillingCategory(billingCycle);
    const resolvedTier: BillingTierId =
      planTier || (billingCycle === '30d' ? 'custom' : 'starter');
    try {
      if (onCheckout) {
        await onCheckout(clampedValue);
        return;
      }
      if (onStartCheckout) {
        await onStartCheckout({
          tier: resolvedTier,
          addonType: 'extra_seats',
          extraSeats: clampedValue,
          billingCycle,
          billingCategory: resolvedCategory,
          targetEntitlementId,
        });
        return;
      }
      const wsId = workspaceId || 'default';
      const idToken = auth?.currentUser ? await auth.currentUser.getIdToken() : undefined;
      const res = await requestDodoCheckoutSession({
        workspaceId: wsId,
        tier: resolvedTier,
        addonType: 'extra_seats',
        extraSeats: clampedValue,
        billingCycle,
        billingCategory: resolvedCategory,
        targetEntitlementId,
        idToken,
      });
      window.location.assign(res.checkoutUrl);
    } catch (err) {
      setCheckoutError(
        err instanceof Error ? err.message : 'Unable to start checkout right now.'
      );
    } finally {
      setInternalCheckoutLoading(false);
    }
  };

  const cycleLabel =
    billingCycle === '30d' ? '30-Day Pass add-on rate' : 'Multi-Year Pass add-on rate';

  const packSummaryText = breakdown.packs
    .map((p) => `${p.quantity} × ${p.packCount}-seat`)
    .join(' + ');

  return (
    <div
      data-testid={`${testIdPrefix}-stepper`}
      className="studio-card p-4 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-[rgba(15,23,42,0.06)]">
        <div>
          <p className="text-xs font-semibold text-[#0F172A]">
            Extra Staff Seats Quantity{' '}
            <span className="text-[#64748B] font-normal">({cycleLabel})</span>
          </p>
          <p className="text-[11px] text-[#64748B] font-mono tabular-nums mt-0.5">
            ${breakdown.unitRateFormatted} / seat · 5-pack ${breakdown.pack5PriceFormatted} ·
            10-pack ${breakdown.pack10PriceFormatted}
          </p>
        </div>
        <div className="text-left sm:text-right shrink-0">
          <span className="text-[11px] font-mono text-[#64748B] block">
            Seat Add-On
          </span>
          <span
            data-testid={`${testIdPrefix}-subtotal`}
            className="text-base font-bold font-mono tabular-nums text-[#0F172A]"
          >
            +${breakdown.formattedTotal}
          </span>
        </div>
      </div>

      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        {/* Interactive - [ N ] + Counter */}
        <div className="flex items-center gap-2">
          <div className="inline-flex items-center border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#161F30] overflow-hidden">
            <button
              type="button"
              disabled={disabled || clampedValue <= min}
              data-testid={`${testIdPrefix}-decrement`}
              aria-label="Decrease extra seats"
              onClick={() => commitSeats(clampedValue - 1)}
              className="studio-press h-10 w-10 flex items-center justify-center text-[#334155] dark:text-slate-200 hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-40 disabled:cursor-not-allowed border-r border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] cursor-pointer"
            >
              <Minus className="w-4 h-4" />
            </button>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Extra staff seats count"
              data-testid={`${testIdPrefix}-input`}
              disabled={disabled}
              value={inputDraft}
              onChange={handleInputChange}
              onBlur={handleInputBlur}
              onKeyDown={handleInputKeyDown}
              className="h-10 w-20 px-2 text-center text-sm font-bold font-mono tabular-nums text-[#0F172A] dark:text-slate-100 bg-white dark:bg-[#0F1623] focus:outline-none focus:bg-[#EFF6FF] dark:focus:bg-blue-950/40"
            />
            <button
              type="button"
              disabled={disabled || clampedValue >= max}
              data-testid={`${testIdPrefix}-increment`}
              aria-label="Increase extra seats"
              onClick={() => commitSeats(clampedValue + 1)}
              className="studio-press h-10 w-10 flex items-center justify-center text-[#334155] dark:text-slate-200 hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-40 disabled:cursor-not-allowed border-l border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] cursor-pointer"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>

          <span className="text-xs text-[#64748B] dark:text-slate-400 font-mono tabular-nums whitespace-nowrap">
            Max {max}
          </span>
        </div>

        {/* Additive Quick-Add Preset Buttons & Optional Direct Checkout */}
        <div className="flex flex-wrap items-center gap-2">
          {showResetZero && min === 0 && (
            <button
              type="button"
              disabled={disabled || clampedValue === 0}
              data-testid={`${testIdPrefix}-reset`}
              onClick={() => commitSeats(0)}
              className="studio-press h-9 px-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#E2E8F0] dark:hover:bg-[#1E293B] disabled:opacity-40 disabled:cursor-not-allowed text-[#334155] dark:text-slate-200 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset to 0</span>
            </button>
          )}
          <button
            type="button"
            disabled={disabled || clampedValue >= max}
            data-testid={`${testIdPrefix}-preset-1`}
            onClick={() => handleAdditivePreset(1)}
            className="studio-press h-9 px-3 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:border-[#0F172A] dark:hover:border-blue-500 hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-40 disabled:cursor-not-allowed text-[#0F172A] dark:text-slate-100 text-xs font-semibold font-mono tabular-nums rounded-lg whitespace-nowrap cursor-pointer"
          >
            {presetLabels.one}
          </button>
          <button
            type="button"
            disabled={disabled || clampedValue >= max}
            data-testid={`${testIdPrefix}-preset-5`}
            onClick={() => handleAdditivePreset(5)}
            className="studio-press h-9 px-3 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:border-[#0F172A] dark:hover:border-blue-500 hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-40 disabled:cursor-not-allowed text-[#0F172A] dark:text-slate-100 text-xs font-semibold font-mono tabular-nums rounded-lg whitespace-nowrap cursor-pointer"
          >
            {presetLabels.five}
          </button>
          <button
            type="button"
            disabled={disabled || clampedValue >= max}
            data-testid={`${testIdPrefix}-preset-10`}
            onClick={() => handleAdditivePreset(10)}
            className="studio-press h-9 px-3 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:border-[#0F172A] dark:hover:border-blue-500 hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] disabled:opacity-40 disabled:cursor-not-allowed text-[#0F172A] dark:text-slate-100 text-xs font-semibold font-mono tabular-nums rounded-lg whitespace-nowrap cursor-pointer"
          >
            {presetLabels.ten}
          </button>

          {(showCheckoutButton || Boolean(onCheckout)) && (
            <button
              type="button"
              disabled={disabled || effectiveCheckingOut || clampedValue < 1}
              data-testid={`${testIdPrefix}-checkout-btn`}
              onClick={() => void handleDirectCheckout()}
              className="studio-press h-9 px-3.5 bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <CreditCard className="w-3.5 h-3.5" />
              <span>
                {effectiveCheckingOut
                  ? 'Redirecting...'
                  : checkoutButtonText || `Checkout +${breakdown.grantedSeats} Seats`}
              </span>
            </button>
          )}
        </div>
      </div>

      {checkoutError && (
        <p
          data-testid={`${testIdPrefix}-checkout-error`}
          className="text-xs text-[#DC2626] font-medium"
        >
          {checkoutError}
        </p>
      )}

      {/* Optimal Pack Breakdown & Savings Feedback */}
      <div
        data-testid={`${testIdPrefix}-breakdown`}
        className="pt-2.5 border-t border-[rgba(15,23,42,0.06)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
      >
        {breakdown.grantedSeats === 0 ? (
          <span className="text-[#64748B]">
            No extra staff seats added — proceed with base plan seats only.
          </span>
        ) : (
          <>
            <span className="text-[#334155] font-mono tabular-nums">
              Dodo pack mix: <strong className="text-[#0F172A]">{packSummaryText}</strong> (
              {breakdown.grantedSeats} extra {breakdown.grantedSeats === 1 ? 'seat' : 'seats'})
            </span>
            {breakdown.autoUpgraded ? (
              <span
                data-testid={`${testIdPrefix}-auto-upgrade`}
                className="font-semibold text-[#059669] font-mono tabular-nums"
              >
                Auto-upgraded {breakdown.requestedSeats} &rarr; {breakdown.grantedSeats} seats
                {breakdown.autoUpgradeSavingsCents > 0
                  ? ` (saves $${breakdown.formattedAutoUpgradeSavings})`
                  : ''}
              </span>
            ) : breakdown.savingsCents > 0 ? (
              <span className="font-semibold text-[#059669] font-mono tabular-nums">
                Bundle saves ${breakdown.formattedSavings}
              </span>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
