import React, { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import {
  BillingTierId,
  EntitlementBillingCategory,
  ExtraSeatBillingCycle,
  PlanConfig,
  WorkspaceBillingSummary,
  billingCategoryToSeatCycle,
  calculateExtraSeatsBreakdown,
  evaluateDowngradeSeatRequirement,
  getClientPlanCatalog,
  resolvePlanSeatBillingCycle,
} from '../lib/billingPlans';
import { ExtraSeatStepper } from './ExtraSeatStepper';
import { requestDodoCheckoutSession } from '../lib/clientCheckout';
import { auth } from '../lib/firebase';

interface UpgradeModalProps {
  open: boolean;
  onClose: () => void;
  billingSummary: WorkspaceBillingSummary;
  workspaceName: string;
  isAuthenticated: boolean;
  isDemoMode?: boolean;
  isCompanyAdmin: boolean;
  activeStaffCount?: number;
  pendingInvitesCount?: number;
  onOpenSettingsTab?: (tab: 'team') => void;
  onOpenAuth?: (mode?: 'login' | 'signup') => void;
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
}

export function UpgradeModal({
  open,
  onClose,
  billingSummary,
  workspaceName,
  isAuthenticated,
  isDemoMode = false,
  isCompanyAdmin,
  activeStaffCount,
  pendingInvitesCount,
  onOpenSettingsTab,
  onOpenAuth,
  onStartCheckout,
}: UpgradeModalProps) {
  const { plans } = getClientPlanCatalog();
  const [overrideCurrentPass, setOverrideCurrentPass] = useState(false);
  const [standaloneExtraSeats, setStandaloneExtraSeats] = useState<number>(1);
  const [selectedSeatCategory, setSelectedSeatCategory] =
    useState<EntitlementBillingCategory | null>(null);
  const [loadingTarget, setLoadingTarget] = useState<string | null>(null);
  const [checkoutMessage, setCheckoutMessage] = useState<string | null>(null);
  const checkoutInFlightRef = useRef(false);

  useEffect(() => {
    if (open) {
      setCheckoutMessage(null);
      setOverrideCurrentPass(false);
      setStandaloneExtraSeats(1);
      setSelectedSeatCategory(null);
      setLoadingTarget(null);
      checkoutInFlightRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const availableCategories = billingSummary.availableExtraSeatCategories;
  const effectiveSeatCategory: EntitlementBillingCategory =
    selectedSeatCategory && availableCategories.includes(selectedSeatCategory)
      ? selectedSeatCategory
      : billingSummary.activeBillingCategory ??
        availableCategories[0] ??
        (billingSummary.planId === 'custom' ? 'monthly' : 'multi_year');
  const activeWorkspaceCycle = billingCategoryToSeatCycle(effectiveSeatCategory);
  const targetSeatPass =
    billingSummary.activePass?.billingCategory === effectiveSeatCategory
      ? billingSummary.activePass
      : billingSummary.scheduledQueue.find((q) => q.billingCategory === effectiveSeatCategory) ??
        null;

  const standaloneBreakdown = calculateExtraSeatsBreakdown(
    standaloneExtraSeats,
    activeWorkspaceCycle
  );

  const shouldOverrideNow = Boolean(billingSummary.isPlanActive && overrideCurrentPass);

  const handleDirectPlanCheckout = async (plan: PlanConfig) => {
    if (!isAuthenticated || isDemoMode) {
      onClose();
      onOpenAuth?.('signup');
      return;
    }
    if (!isCompanyAdmin || checkoutInFlightRef.current) return;

    if (shouldOverrideNow) {
      const seatCheck = evaluateDowngradeSeatRequirement({
        activeStaffCount: activeStaffCount ?? billingSummary.activeStaffCount,
        pendingInvitesCount: pendingInvitesCount ?? billingSummary.pendingInvitesCount,
        planSeats: plan.seats,
        bundledExtraSeats: 0,
      });
      if (seatCheck.blocked) {
        setCheckoutMessage(
          `${seatCheck.warningMessage} Uncheck "Activate immediately (Override)" to queue this pass cleanly, or remove ${seatCheck.shortfall} ${seatCheck.shortfall === 1 ? 'member' : 'members'} in Team & Roles first.`
        );
        return;
      }
    }

    const cycle = resolvePlanSeatBillingCycle(plan);
    checkoutInFlightRef.current = true;
    setCheckoutMessage(null);
    setLoadingTarget(plan.id);
    try {
      if (onStartCheckout) {
        await onStartCheckout({
          tier: plan.id,
          addonType: 'plan',
          extraSeats: 0,
          billingCycle: cycle,
          overrideCurrentPass: shouldOverrideNow,
        });
      } else {
        const idToken = auth?.currentUser ? await auth.currentUser.getIdToken() : undefined;
        const res = await requestDodoCheckoutSession({
          workspaceId: 'current',
          tier: plan.id,
          addonType: 'plan',
          extraSeats: 0,
          billingCycle: cycle,
          overrideCurrentPass: shouldOverrideNow,
          idToken,
        });
        window.location.assign(res.checkoutUrl);
      }
    } catch (err) {
      setCheckoutMessage(
        err instanceof Error
          ? err.message
          : 'Online checkout is being activated. Please contact support.'
      );
    } finally {
      checkoutInFlightRef.current = false;
      setLoadingTarget(null);
    }
  };

  const handleExtraSeatsCheckout = async () => {
    if (!isAuthenticated || isDemoMode) {
      onClose();
      onOpenAuth?.('signup');
      return;
    }
    if (!isCompanyAdmin || !billingSummary.isPlanActive || checkoutInFlightRef.current) return;
    checkoutInFlightRef.current = true;
    setCheckoutMessage(null);
    setLoadingTarget('extra_seats');
    try {
      const tier =
        targetSeatPass?.planKey && targetSeatPass.planKey !== 'unactivated'
          ? targetSeatPass.planKey
          : billingSummary.planId === 'unactivated'
            ? 'starter'
            : billingSummary.planId;
      if (onStartCheckout) {
        await onStartCheckout({
          tier,
          addonType: 'extra_seats',
          extraSeats: standaloneExtraSeats,
          billingCycle: activeWorkspaceCycle,
          billingCategory: effectiveSeatCategory,
          ...(targetSeatPass?.entitlementId
            ? { targetEntitlementId: targetSeatPass.entitlementId }
            : {}),
        });
      } else {
        const idToken = auth?.currentUser ? await auth.currentUser.getIdToken() : undefined;
        const res = await requestDodoCheckoutSession({
          workspaceId: 'current',
          tier,
          addonType: 'extra_seats',
          extraSeats: standaloneExtraSeats,
          billingCycle: activeWorkspaceCycle,
          billingCategory: effectiveSeatCategory,
          targetEntitlementId: targetSeatPass?.entitlementId,
          idToken,
        });
        window.location.assign(res.checkoutUrl);
      }
    } catch (err) {
      setCheckoutMessage(
        err instanceof Error
          ? err.message
          : 'Online checkout is being activated. Please contact support.'
      );
    } finally {
      checkoutInFlightRef.current = false;
      setLoadingTarget(null);
    }
  };

  const isDemoPreview = isDemoMode || !isAuthenticated;
  const canPurchaseExtraSeats = Boolean(
    !isDemoPreview && isAuthenticated && billingSummary.isPlanActive
  );
  const customPassPlan = plans.find((p) => p.id === 'custom');
  const multiYearPlans = plans.filter((p) => p.id !== 'custom');

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/50 flex items-center justify-center p-4 overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upgrade-modal-title"
      data-testid="upgrade-modal"
    >
      <div
        className="fixed inset-0"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative z-10 bg-white border border-slate-200 rounded-xl shadow-2xl w-[calc(100vw-1.5rem)] sm:w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 bg-white">
          <div className="min-w-0">
            <h2 id="upgrade-modal-title" className="text-lg font-semibold text-slate-900 font-display truncate">
              {canPurchaseExtraSeats
                ? 'Workspace Passes & Extra Staff Seats'
                : isDemoPreview
                  ? 'Workspace Passes — Pricing Preview'
                  : 'Workspace Passes'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 truncate">
              {workspaceName} · Owner account is always excluded from staff invite limits
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close upgrade modal"
            className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
          {checkoutMessage && (
            <div
              data-testid="upgrade-checkout-notice"
              className="p-3.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-start justify-between gap-3"
            >
              <div className="space-y-2 min-w-0">
                <p>{checkoutMessage}</p>
                {onOpenSettingsTab && checkoutMessage.includes('Team & Roles') && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenSettingsTab('team');
                    }}
                    className="h-8 px-3 bg-white border border-amber-300 hover:bg-amber-100 text-amber-950 font-semibold rounded-md cursor-pointer"
                  >
                    Manage Team &amp; Roles
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setCheckoutMessage(null)}
                className="font-semibold underline shrink-0 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {isDemoPreview && (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span>
                You are previewing passes in the <strong>Interactive Live Demo</strong>. Create a free cloud account to activate a pass and invite your team.
              </span>
              <button
                type="button"
                data-testid="upgrade-demo-signup-cta"
                onClick={() => {
                  onClose();
                  onOpenAuth?.('signup');
                }}
                className="h-9 px-3.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign up to checkout
              </button>
            </div>
          )}

          {!isDemoPreview && isCompanyAdmin && billingSummary.isPlanActive && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
              <label className="flex items-start gap-2.5 text-xs text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="upgrade-override-current-pass-checkbox"
                  checked={overrideCurrentPass}
                  onChange={(e) => {
                    setOverrideCurrentPass(e.target.checked);
                    setCheckoutMessage(null);
                  }}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>
                  <strong className="font-semibold text-slate-900">
                    Activate next pass immediately (Override current {billingSummary.planName})
                  </strong>
                  <span className="block text-slate-600 mt-0.5">
                    {overrideCurrentPass
                      ? 'Clicking Get Pass on any card will replace your current active pass right away upon checkout.'
                      : 'Default: Clicking Get Pass queues the new pass cleanly after your current pass finishes.'}
                  </span>
                </span>
              </label>
            </div>
          )}

          {customPassPlan && (() => {
            const isCurrent =
              billingSummary.isPlanActive && billingSummary.planId === customPassPlan.id;
            return (
              <div
                data-testid={`plan-card-${customPassPlan.id}`}
                className="rounded-xl p-5 border border-slate-200 bg-slate-50/70 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              >
                <div className="flex flex-col sm:flex-row sm:items-center gap-4 min-w-0">
                  <div className="shrink-0 sm:min-w-[140px]">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900 font-display">
                        {customPassPlan.name}
                      </h3>
                      {isCurrent && (
                        <span className="px-2 py-0.5 text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-md whitespace-nowrap">
                          Current
                        </span>
                      )}
                    </div>
                    <div className="flex items-baseline gap-1.5 mt-1">
                      <span className="text-2xl font-bold font-mono tabular-nums text-slate-900">
                        ${customPassPlan.price}
                      </span>
                      <span className="text-[11px] font-medium text-slate-500">
                        {customPassPlan.billingLabel}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1.5 min-w-0 sm:border-l sm:border-slate-200 sm:pl-4">
                    <p className="text-xs font-semibold text-slate-800 font-mono tabular-nums">
                      You + {customPassPlan.seats} Staff Invite · {customPassPlan.description}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                      <span className="inline-flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        Owner excluded from seats
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        {customPassPlan.durationDays}-day pass (no auto-renew)
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        Full BYOS cloud sync
                      </span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={loadingTarget !== null || (isAuthenticated && !isCompanyAdmin)}
                  data-testid={`checkout-plan-${customPassPlan.id}`}
                  onClick={() => void handleDirectPlanCheckout(customPassPlan)}
                  className={`h-9 px-4 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                    isCurrent
                      ? 'bg-slate-200 hover:bg-slate-300 text-slate-900'
                      : 'bg-slate-900 hover:bg-slate-800 text-white'
                  }`}
                >
                  {loadingTarget === customPassPlan.id
                    ? 'Redirecting...'
                    : isDemoPreview
                      ? 'Sign up to checkout'
                      : 'Get Pass'}
                </button>
              </div>
            );
          })()}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {multiYearPlans.map((plan) => {
              const isCurrent =
                billingSummary.isPlanActive && billingSummary.planId === plan.id;
              return (
                <div
                  key={plan.id}
                  data-testid={`plan-card-${plan.id}`}
                  className={`rounded-xl p-4 sm:p-5 flex flex-col justify-between gap-4 border ${
                    plan.popular
                      ? 'border-blue-600 bg-blue-50/20'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2 min-h-[22px]">
                      <h3 className="text-sm font-semibold text-slate-900 font-display truncate">
                        {plan.name}
                      </h3>
                      {plan.popular ? (
                        <span className="px-2 py-0.5 text-[11px] font-semibold bg-blue-600 text-white rounded-md whitespace-nowrap shrink-0">
                          Popular
                        </span>
                      ) : isCurrent ? (
                        <span className="px-2 py-0.5 text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-md whitespace-nowrap shrink-0">
                          Current
                        </span>
                      ) : null}
                    </div>

                    <div>
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-2xl font-bold font-mono tabular-nums text-slate-900">
                          ${plan.price}
                        </span>
                        {plan.monthlyEquiv && (
                          <span className="text-[11px] font-mono tabular-nums text-slate-500">
                            ({plan.monthlyEquiv})
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] font-medium text-slate-500 mt-0.5">
                        {plan.id === 'growth' || plan.id === 'enterprise' || plan.billingLabel === '3 Years' || plan.billingLabel === '4 Years'
                          ? '2 Years'
                          : plan.billingLabel}
                      </p>
                      <p className="text-xs font-semibold text-slate-800 mt-2 font-mono tabular-nums">
                        You + {plan.seats} Staff Invites
                      </p>
                    </div>

                    <p className="text-xs text-slate-600 leading-relaxed">
                      {plan.description}
                    </p>

                    <ul className="space-y-1.5 text-xs text-slate-700 pt-1">
                      <li className="flex items-center gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        <span>Owner excluded from seats</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        <span>
                          {plan.id === 'growth' || plan.id === 'enterprise' || plan.billingLabel === '3 Years' || plan.billingLabel === '4 Years'
                            ? '2 Years'
                            : plan.billingLabel} access ({plan.durationDays} days, no auto-renew)
                        </span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        <span>Full BYOS cloud sync</span>
                      </li>
                    </ul>
                  </div>

                  <button
                    type="button"
                    disabled={loadingTarget !== null || (isAuthenticated && !isCompanyAdmin)}
                    data-testid={`checkout-plan-${plan.id}`}
                    onClick={() => void handleDirectPlanCheckout(plan)}
                    className={`w-full h-9 px-3 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                      plan.popular
                        ? 'bg-blue-600 hover:bg-blue-700 text-white'
                        : isCurrent
                          ? 'bg-slate-100 hover:bg-slate-200 text-slate-900'
                          : 'bg-slate-900 hover:bg-slate-800 text-white'
                    }`}
                  >
                    {loadingTarget === plan.id
                      ? 'Redirecting...'
                      : isDemoPreview
                        ? 'Sign up to checkout'
                        : 'Get Pass'}
                  </button>
                </div>
              );
            })}
          </div>

          {/* Standalone Extra Staff Seats Add-On Card (Always Separate From Pass Purchases) */}
          {canPurchaseExtraSeats && (
            <div className="p-5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900">
                    Buy Extra Staff Seats ({activeWorkspaceCycle === '30d' ? '30-Day Pass Rate' : 'Multi-Year Rate'})
                  </p>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Separate add-on transaction. Seats bind strictly to your{' '}
                    <strong>
                      {effectiveSeatCategory === 'monthly'
                        ? '30-Day Monthly'
                        : '1–2 Year Multi-Year'}
                    </strong>{' '}
                    pass window with zero cross-category carryover.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="checkout-extra-seats-btn"
                  disabled={loadingTarget !== null || !isCompanyAdmin}
                  onClick={() => void handleExtraSeatsCheckout()}
                  className="h-9 px-4 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold font-mono tabular-nums rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {loadingTarget === 'extra_seats'
                    ? 'Redirecting...'
                    : `Buy ${standaloneBreakdown.grantedSeats} Extra ${standaloneBreakdown.grantedSeats === 1 ? 'Seat' : 'Seats'} ($${standaloneBreakdown.formattedTotal}) via Dodo`}
                </button>
              </div>

              {availableCategories.length > 1 && (
                <div className="p-2.5 bg-white border border-slate-200 rounded-lg flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-700">Apply seats to:</span>
                  <div className="inline-flex border border-slate-200 rounded-md overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setSelectedSeatCategory('monthly')}
                      className={`h-8 px-2.5 font-semibold cursor-pointer ${
                        effectiveSeatCategory === 'monthly'
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      30-Day Pass
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedSeatCategory('multi_year')}
                      className={`h-8 px-2.5 font-semibold border-l border-slate-200 cursor-pointer ${
                        effectiveSeatCategory === 'multi_year'
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      Multi-Year Pass
                    </button>
                  </div>
                </div>
              )}

              <ExtraSeatStepper
                value={standaloneExtraSeats}
                min={1}
                max={500}
                billingCycle={activeWorkspaceCycle}
                disabled={loadingTarget !== null}
                presetLabels={{ one: '+1', five: '+5', ten: '+10' }}
                testIdPrefix="upgrade-standalone-seat"
                onChange={setStandaloneExtraSeats}
                onCheckout={() => void handleExtraSeatsCheckout()}
                isCheckingOut={loadingTarget === 'extra_seats'}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
