import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Gift,
  HardDrive,
  History,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Users,
} from 'lucide-react';
import { AiTopUpModal } from './AiTopUpModal';
import {
  BillingTierId,
  EntitlementBillingCategory,
  ExtraSeatBillingCycle,
  PlanConfig,
  SELF_SERVE_REFUND_WINDOW_DAYS,
  WorkspaceBillingSummary,
  billingCategoryToSeatCycle,
  calculateExtraSeatsBreakdown,
  evaluateDowngradeSeatRequirement,
  getClientAiCreditPacks,
  getClientPlanCatalog,
  resolvePlanSeatBillingCycle,
} from '../lib/billingPlans';
import { PaymentRecord, Workspace, WorkspaceMember } from '../types/crm';
import { ExtraSeatStepper } from './ExtraSeatStepper';
import { requestDodoCheckoutSession } from '../lib/clientCheckout';
import { auth } from '../lib/firebase';

export type SettingsTabId = 'general' | 'byos' | 'byok' | 'security' | 'trash';

interface PricingBillingViewProps {
  workspace: Workspace | null;
  billingSummary: WorkspaceBillingSummary;
  payments: PaymentRecord[];
  workspaceMembers?: WorkspaceMember[];
  activeStaffCount: number;
  pendingInvitesCount: number;
  isAuthenticated: boolean;
  isDemoMode?: boolean;
  isCompanyAdmin: boolean;
  onOpenAuth?: (mode?: 'login' | 'signup') => void;
  onOpenSettingsTab: (tab: SettingsTabId) => void;
  onOpenTeamHubMembers?: () => void;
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
  onRequestRefund: (params?: {
    paymentId?: string;
    entitlementId?: string;
  }) => Promise<{
    refundId: string | null;
    paymentId: string;
    entitlementId?: string | null;
    licenseStatus?: string;
    planName?: string;
    restoredPlanName?: string | null;
    queuedCount?: number;
    queueRecalculated?: boolean;
  }>;
  onOverridePass?: (entitlementId: string) => Promise<{
    ok: true;
    activatedEntitlementId: string;
    overriddenEntitlementId: string | null;
    planId: string;
    planName: string;
    baseSeats: number;
    extraSeats: number;
    licenseExpiresAt: string | null;
    graceEndsAt: string | null;
  }>;
  onSyncEntitlements?: () => Promise<void>;
  onRefreshBilling?: () => Promise<void>;
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function formatDateDisplay(value: Date | null | undefined): string {
  if (!value || Number.isNaN(value.getTime())) return '—';
  return value.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function formatOverrideTimestamp(value: Date | null | undefined): string {
  if (!value || Number.isNaN(value.getTime())) return '—';
  const day = String(value.getDate()).padStart(2, '0');
  const month = SHORT_MONTHS[value.getMonth()] ?? 'Jan';
  const year = value.getFullYear();
  const hours = String(value.getHours()).padStart(2, '0');
  const mins = String(value.getMinutes()).padStart(2, '0');
  const secs = String(value.getSeconds()).padStart(2, '0');
  return `${day} ${month} ${year}, ${hours}:${mins}:${secs}`;
}

function formatPaymentAmount(amount: number | null, currency: string): string {
  if (amount === null || !Number.isFinite(amount)) return '—';
  const normalized = currency || 'USD';
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: normalized,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount / 100);
  } catch {
    return `$${(amount / 100).toFixed(2)} ${normalized}`;
  }
}

export const PricingBillingView: React.FC<PricingBillingViewProps> = ({
  workspace,
  billingSummary,
  payments,
  workspaceMembers = [],
  activeStaffCount,
  pendingInvitesCount,
  isAuthenticated,
  isDemoMode = false,
  isCompanyAdmin,
  onOpenAuth,
  onOpenSettingsTab: _onOpenSettingsTab,
  onOpenTeamHubMembers,
  onStartCheckout,
  onRequestRefund,
  onOverridePass,
  onSyncEntitlements,
  onRefreshBilling,
}) => {
  const { plans } = useMemo(() => getClientPlanCatalog(), []);
  const [overrideCurrentPassOnCheckout, setOverrideCurrentPassOnCheckout] = useState(false);
  const [standaloneExtraSeats, setStandaloneExtraSeats] = useState<number>(1);
  const [selectedSeatCategory, setSelectedSeatCategory] =
    useState<EntitlementBillingCategory | null>(null);
  const [loadingTarget, setLoadingTarget] = useState<string | null>(null);
  const [billingNotice, setBillingNotice] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const [refundConfirmTarget, setRefundConfirmTarget] = useState<{
    paymentId?: string;
    entitlementId?: string;
    planName: string;
    source: 'summary' | 'queue' | 'panel' | 'ledger';
  } | null>(null);
  const [refundProcessing, setRefundProcessing] = useState(false);
  const [overrideConfirmId, setOverrideConfirmId] = useState<string | null>(null);
  const [overrideProcessingId, setOverrideProcessingId] = useState<string | null>(null);
  const [refreshingPasses, setRefreshingPasses] = useState(false);
  const [showAiTopUp, setShowAiTopUp] = useState(false);

  const syncOnceForWsRef = useRef<string | null>(null);
  const checkoutInFlightRef = useRef(false);
  const refundInFlightRef = useRef(false);
  const overrideInFlightRef = useRef(false);

  const isDemoPreview = isDemoMode || !isAuthenticated;
  const availableCategories = billingSummary.availableExtraSeatCategories;
  const effectiveSeatCategory: EntitlementBillingCategory =
    selectedSeatCategory && availableCategories.includes(selectedSeatCategory)
      ? selectedSeatCategory
      : billingSummary.activeBillingCategory ??
        availableCategories[0] ??
        (billingSummary.planId === 'custom' ? 'monthly' : 'multi_year');
  const activeWorkspaceCycle: ExtraSeatBillingCycle = billingCategoryToSeatCycle(
    effectiveSeatCategory
  );
  const categorySeatPasses = useMemo(() => {
    const allLive = [
      ...(billingSummary.activePass ? [billingSummary.activePass] : []),
      ...billingSummary.scheduledQueue,
    ];
    return allLive.filter((q) => q.billingCategory === effectiveSeatCategory);
  }, [billingSummary.activePass, billingSummary.scheduledQueue, effectiveSeatCategory]);

  const targetSeatPass = categorySeatPasses[0] ?? null;
  const categoryPoolExpiresAt = useMemo(() => {
    if (categorySeatPasses.length === 0) return null;
    if (categorySeatPasses.some((p) => p.expiresAt === null)) return null;
    return categorySeatPasses[categorySeatPasses.length - 1]?.expiresAt ?? null;
  }, [categorySeatPasses]);

  useEffect(() => {
    if (isDemoPreview || !isAuthenticated || !workspace?.id || !onSyncEntitlements) return;
    if (syncOnceForWsRef.current === workspace.id) return;
    syncOnceForWsRef.current = workspace.id;
    void onSyncEntitlements();
  }, [isDemoPreview, isAuthenticated, workspace?.id, onSyncEntitlements]);

  const displayPayments = useMemo(() => {
    const nonRefundByPayId = new Map<string, PaymentRecord>();
    const nonRefundByEntId = new Map<string, PaymentRecord>();
    for (const p of payments) {
      if (p.kind !== 'refund') {
        if (p.paymentId) nonRefundByPayId.set(p.paymentId, p);
        if (p.entitlementId) nonRefundByEntId.set(p.entitlementId, p);
      }
    }
    const mirrorRefundedPayIds = new Set<string>();
    const mirrorRefundedEntIds = new Set<string>();
    for (const p of payments) {
      if (p.kind === 'refund') {
        if (p.paymentId && nonRefundByPayId.has(p.paymentId)) {
          mirrorRefundedPayIds.add(p.paymentId);
        }
        if (p.entitlementId && nonRefundByEntId.has(p.entitlementId)) {
          mirrorRefundedEntIds.add(p.entitlementId);
        }
      }
    }
    const seenRefundFallbackKeys = new Set<string>();
    const result: PaymentRecord[] = [];
    for (const p of payments) {
      if (p.kind === 'refund') {
        const matchesOriginal =
          (p.paymentId && nonRefundByPayId.has(p.paymentId)) ||
          (p.entitlementId && nonRefundByEntId.has(p.entitlementId));
        if (matchesOriginal) {
          continue;
        }
        const dedupeKey = p.paymentId || p.entitlementId || p.id;
        if (seenRefundFallbackKeys.has(dedupeKey)) {
          continue;
        }
        seenRefundFallbackKeys.add(dedupeKey);
        result.push(p);
        continue;
      }
      const hasMirrorRefund =
        (p.paymentId && mirrorRefundedPayIds.has(p.paymentId)) ||
        (p.entitlementId && mirrorRefundedEntIds.has(p.entitlementId));
      result.push(
        hasMirrorRefund && p.status !== 'refunded' ? { ...p, status: 'refunded' } : p
      );
    }
    return result;
  }, [payments]);

  const paymentHistoryItems = useMemo(
    () => displayPayments.filter((p) => p.kind !== 'override' && p.status !== 'overridden'),
    [displayPayments]
  );

  const overrideHistoryItems = useMemo(() => {
    const entitlementById = new Map<
      string,
      NonNullable<WorkspaceBillingSummary['allEntitlements']>[number]
    >();
    for (const ent of billingSummary.allEntitlements ?? []) {
      if (ent.entitlementId) {
        entitlementById.set(ent.entitlementId, ent);
      }
    }

    const originalPaymentByEntId = new Map<string, PaymentRecord>();
    for (const p of displayPayments) {
      if (p.kind !== 'override' && p.status !== 'overridden' && p.entitlementId) {
        originalPaymentByEntId.set(p.entitlementId, p);
      }
    }

    return displayPayments
      .filter((p) => p.kind === 'override' || p.status === 'overridden')
      .map((pay) => {
        const closedEnt = pay.entitlementId ? entitlementById.get(pay.entitlementId) : undefined;
        const originalPay = pay.entitlementId
          ? originalPaymentByEntId.get(pay.entitlementId)
          : undefined;
        const planMatch = plans.find((pl) => pl.id === (closedEnt?.planKey ?? pay.tier));

        const closedPassName =
          (pay.planName || closedEnt?.planName || planMatch?.name || pay.tier)
            .replace(/\s*\(Overridden\)$/i, '')
            .trim() || 'Workspace Pass';

        const supersedingId =
          pay.overriddenByEntitlementId || closedEnt?.overriddenByEntitlementId || '';
        const supersedingEnt = supersedingId ? entitlementById.get(supersedingId) : undefined;
        const supersedingPay = supersedingId
          ? originalPaymentByEntId.get(supersedingId)
          : undefined;
        const supersedingPassName =
          supersedingEnt?.planName ||
          (supersedingPay?.planName ? supersedingPay.planName.replace(/\s*\(Overridden\)$/i, '').trim() : '') ||
          (supersedingId ? `Pass (${supersedingId.slice(0, 12)})` : 'Newer Active Pass');

        const seatsClosed = Math.max(
          0,
          closedEnt?.seats ?? planMatch?.seats ?? originalPay?.extraSeatsGranted ?? 0
        );
        const timestamp = closedEnt?.overriddenAt ?? pay.createdAt;

        return {
          id: pay.id,
          referenceId: pay.paymentId || pay.entitlementId || pay.id,
          closedPassName,
          supersedingPassName,
          seatsClosed,
          timestamp,
          reason: pay.reason,
        };
      });
  }, [displayPayments, billingSummary.allEntitlements, plans]);

  const standaloneBreakdown = calculateExtraSeatsBreakdown(
    standaloneExtraSeats,
    activeWorkspaceCycle
  );

  const customPassPlan = plans.find((p) => p.id === 'custom');
  const multiYearPlans = plans.filter((p) => p.id !== 'custom');

  const invitedTotalCount = Math.max(0, activeStaffCount + pendingInvitesCount);
  const isUnpaidOrExpired = Boolean(!isDemoPreview && isAuthenticated && !billingSummary.isPlanActive);

  const storageLabel =
    !workspace?.storageConnected || !workspace?.storageProvider || workspace.storageProvider === 'none'
      ? 'Not Connected (Local Cache)'
      : workspace.storageProvider === 'onedrive'
        ? 'Microsoft OneDrive'
        : workspace.storageProvider === 'dropbox'
          ? 'Dropbox'
          : workspace.storageProvider === 'local-folder'
            ? 'Local Folder'
            : 'Google Drive';

  const handleDirectPlanCheckout = async (plan: PlanConfig) => {
    if (isDemoPreview) {
      onOpenAuth?.('signup');
      return;
    }
    if (!isCompanyAdmin || checkoutInFlightRef.current) return;

    const shouldOverride = Boolean(billingSummary.isPlanActive && overrideCurrentPassOnCheckout);
    if (shouldOverride) {
      const seatCheck = evaluateDowngradeSeatRequirement({
        activeStaffCount,
        pendingInvitesCount,
        planSeats: plan.seats,
        bundledExtraSeats: 0,
      });
      if (seatCheck.blocked) {
        setBillingNotice({
          type: 'error',
          text: `${seatCheck.warningMessage} Uncheck "Activate immediately (Override)" to queue this pass cleanly after your current pass, or remove ${seatCheck.shortfall} ${seatCheck.shortfall === 1 ? 'member' : 'members'} in Team & Roles first.`,
        });
        return;
      }
    }

    const cycle = resolvePlanSeatBillingCycle(plan);
    checkoutInFlightRef.current = true;
    setBillingNotice(null);
    setLoadingTarget(plan.id);
    try {
      if (onStartCheckout) {
        await onStartCheckout({
          tier: plan.id,
          addonType: 'plan',
          extraSeats: 0,
          billingCycle: cycle,
          overrideCurrentPass: shouldOverride,
        });
      } else {
        const idToken = auth?.currentUser ? await auth.currentUser.getIdToken() : undefined;
        const res = await requestDodoCheckoutSession({
          workspaceId: workspace?.id || 'default',
          tier: plan.id,
          addonType: 'plan',
          extraSeats: 0,
          billingCycle: cycle,
          overrideCurrentPass: shouldOverride,
          idToken,
        });
        window.location.assign(res.checkoutUrl);
      }
    } catch (err) {
      setBillingNotice({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Unable to start checkout right now. Please try again.',
      });
    } finally {
      checkoutInFlightRef.current = false;
      setLoadingTarget(null);
    }
  };

  const handleCheckoutExtraSeats = async () => {
    if (isDemoPreview) {
      onOpenAuth?.('signup');
      return;
    }
    if (!isCompanyAdmin || !billingSummary.isPlanActive || checkoutInFlightRef.current) return;
    checkoutInFlightRef.current = true;
    setBillingNotice(null);
    setLoadingTarget('extra_seats');
    try {
      const tier: BillingTierId =
        targetSeatPass?.planKey && targetSeatPass.planKey !== 'unactivated'
          ? targetSeatPass.planKey
          : effectiveSeatCategory === 'monthly'
            ? 'custom'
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
          workspaceId: workspace?.id || 'default',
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
      setBillingNotice({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Unable to start extra seat checkout right now.',
      });
    } finally {
      checkoutInFlightRef.current = false;
      setLoadingTarget(null);
    }
  };

  const handleConfirmRefund = async () => {
    if (refundProcessing || refundInFlightRef.current || !refundConfirmTarget || !isCompanyAdmin) {
      return;
    }
    refundInFlightRef.current = true;
    setBillingNotice(null);
    setRefundProcessing(true);
    try {
      const res = await onRequestRefund({
        ...(refundConfirmTarget.paymentId ? { paymentId: refundConfirmTarget.paymentId } : {}),
        ...(refundConfirmTarget.entitlementId
          ? { entitlementId: refundConfirmTarget.entitlementId }
          : {}),
      });
      setRefundConfirmTarget(null);
      const nextQueueMsg = res.restoredPlanName
        ? ` Queue recalculated: ${res.restoredPlanName} is now active (${res.queuedCount ?? 0} queued remaining).`
        : ' No active passes remain; existing team members & CRM records remain preserved while edits pause until a new pass activates.';
      setBillingNotice({
        type: 'info',
        text: `Instant refund issued for ${refundConfirmTarget.planName} (Ref: ${res.refundId || res.paymentId}).${nextQueueMsg}`,
      });
    } catch (err) {
      setBillingNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to process instant refund right now.',
      });
    } finally {
      refundInFlightRef.current = false;
      setRefundProcessing(false);
    }
  };

  const handleConfirmOverride = async (entitlementId: string) => {
    if (!onOverridePass || overrideProcessingId || overrideInFlightRef.current || !isCompanyAdmin) {
      return;
    }
    overrideInFlightRef.current = true;
    setBillingNotice(null);
    setOverrideProcessingId(entitlementId);
    try {
      const res = await onOverridePass(entitlementId);
      setOverrideConfirmId(null);
      setBillingNotice({
        type: 'success',
        text: `Activated ${res.planName} immediately (${res.baseSeats} base + ${res.extraSeats} extra seats). All preceding active/queued passes and any extra seats tied to them were marked Overridden, and downstream queued passes were shifted cleanly.`,
      });
    } catch (err) {
      setBillingNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to activate scheduled pass right now.',
      });
    } finally {
      overrideInFlightRef.current = false;
      setOverrideProcessingId(null);
    }
  };

  const handleRefreshPasses = async () => {
    if (refreshingPasses || isDemoPreview) return;
    setRefreshingPasses(true);
    try {
      if (onSyncEntitlements) {
        await onSyncEntitlements();
      } else if (onRefreshBilling) {
        await onRefreshBilling();
      }
    } finally {
      setRefreshingPasses(false);
    }
  };

  return (
    <div className="w-full max-w-none space-y-4" data-testid="pricing-billing-view">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div>
          <h2 className="text-lg font-bold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">Pricing &amp; Billing</h2>
          <p className="text-xs text-[#475569] dark:text-slate-400 mt-0.5">
            No auto-renew subscriptions. Activate a 30-day or multi-year pass, manage staff invite slots, and review receipts.
          </p>
        </div>
        {(isDemoMode || billingSummary.isPlanActive) && onOpenTeamHubMembers && (
          <button
            type="button"
            onClick={() => onOpenTeamHubMembers()}
            className="studio-press h-10 px-4 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] text-slate-900 dark:text-slate-100 text-xs font-semibold rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Users className="w-4 h-4 text-slate-600 dark:text-slate-300 shrink-0" />
            <span>Team Hub</span>
          </button>
        )}
      </div>

      {billingNotice && (
        <div
          data-testid="billing-notice-banner"
          className={`p-4 rounded-xl border text-xs flex items-start justify-between gap-3 ${
            billingNotice.type === 'error'
              ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
              : billingNotice.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                : 'bg-blue-50 dark:bg-blue-950/40 border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200'
          }`}
        >
          <span>{billingNotice.text}</span>
          <button
            type="button"
            onClick={() => setBillingNotice(null)}
            className="font-semibold underline shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Unpaid / Expired / Refunded State Banner — STRICTLY NO EXPORT/DOWNLOAD TOOL */}
      {isUnpaidOrExpired && (
        <div
          data-testid="expired-pass-banner"
          className="p-5 bg-white dark:bg-[#0F1623] border border-amber-300 dark:border-amber-800/70 rounded-xl space-y-3"
        >
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1.5 min-w-0">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                {billingSummary.effectiveStatus === 'expired'
                  ? 'Your workspace pass has expired'
                  : billingSummary.effectiveStatus === 'refunded'
                    ? 'Your workspace pass was refunded'
                    : billingSummary.effectiveStatus === 'suspended'
                      ? 'Your workspace access is suspended'
                      : 'Activate a workspace pass to unlock CRM actions'}
              </h3>
              <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                CRM record creation, edits, BYOS cloud sync, File Manager, and Veylo AI are paused while you can still open <strong>Pricing &amp; Billing</strong> and <strong>Settings</strong>.
              </p>
              <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-xs text-slate-700 dark:text-slate-200 flex items-start gap-2.5">
                <HardDrive className="w-4 h-4 text-slate-600 dark:text-slate-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p>
                    <strong>Your files stay yours:</strong> If you connected{' '}
                    <strong>Google Drive, OneDrive, Dropbox, or a Local Folder</strong> before expiry (currently configured: {storageLabel}), your files are already accessible directly inside your own Drive or Folder.
                  </p>
                  <p className="text-slate-600 dark:text-slate-400">
                    If you never connected BYOS storage before expiry, purchase a new pass below to unlock your workspace. Expired accounts are never deleted—returning later and purchasing a pass restores access, reconnects your BYOS storage, and restores previously invited active staff up to your new pass limit.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {isDemoPreview && (
        <div className="px-4 py-2.5 studio-card text-xs text-[#475569] dark:text-slate-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <span>
            You are viewing transparent pass pricing in the <strong className="dark:text-slate-100">Live Demo Sandbox</strong>. Sign up with a real account to purchase a pass and connect cloud BYOS storage.
          </span>
          <button
            type="button"
            onClick={() => onOpenAuth?.('signup')}
            className="studio-press h-8 px-3.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
          >
            Create Account
          </button>
        </div>
      )}

      {/* Excess-Seat Alert (team preserved cleanly, new invites blocked) */}
      {!isDemoPreview && isAuthenticated && billingSummary.excessSeatsCount > 0 && (
        <div
          data-testid="billing-excess-seats-banner"
          className="px-4 py-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800/70 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="text-xs text-amber-950 dark:text-amber-200 space-y-0.5">
              <p className="font-semibold font-mono tabular-nums">
                Seat Capacity Exceeded: {activeStaffCount} active staff on a{' '}
                {billingSummary.totalAllowedStaff}-seat pass ({billingSummary.excessSeatsCount}{' '}
                over limit)
              </p>
              <p className="text-amber-900 dark:text-amber-200/85">
                All existing team members, roles, and CRM history stay intact. New staff invites are paused until you add Extra Seats or remove {billingSummary.excessSeatsCount}{' '}
                {billingSummary.excessSeatsCount === 1 ? 'member' : 'members'}.
              </p>
            </div>
          </div>
          {onOpenTeamHubMembers && (
            <button
              type="button"
              onClick={() => onOpenTeamHubMembers()}
              className="h-9 px-3.5 bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 hover:bg-amber-100 text-amber-950 dark:text-amber-100 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              Manage Team Hub
            </button>
          )}
        </div>
      )}

      {/* Summary Row: Active Pass + Seat Allocation */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {/* Card 1: Current Pass & Instant Refund */}
        <div className="p-4 studio-card flex flex-col justify-between gap-3">
          <div className="space-y-2.5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">Current Workspace Pass</p>
                <h3 className="text-base font-bold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em] mt-0.5">
                  {isDemoPreview ? 'Live Demo Sandbox' : billingSummary.planName}
                </h3>
              </div>
              <span
                className={`text-xs font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                  isDemoPreview
                    ? 'text-slate-600 dark:text-slate-300'
                    : billingSummary.inGracePeriod
                      ? 'text-amber-700 dark:text-amber-400'
                      : billingSummary.isPlanActive
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-amber-700 dark:text-amber-400'
                }`}
              >
                {isDemoPreview
                  ? 'Sandbox Mode'
                  : billingSummary.inGracePeriod
                    ? `Grace Window (${billingSummary.graceDaysRemaining ?? 1}d left)`
                    : billingSummary.effectiveStatus === 'active'
                      ? 'Active'
                      : billingSummary.effectiveStatus === 'expired'
                        ? 'Expired'
                        : billingSummary.effectiveStatus === 'refunded'
                          ? 'Refunded'
                          : billingSummary.effectiveStatus === 'suspended'
                            ? 'Suspended'
                            : 'Unactivated'}
              </span>
            </div>

            {!isDemoPreview && billingSummary.inGracePeriod && (
              <div
                data-testid="billing-grace-period-banner"
                className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 rounded-lg text-xs text-amber-950 dark:text-amber-200"
              >
                <strong className="font-semibold">5-Day Grace Period Active:</strong> Your pass reached its nominal end date on{' '}
                <span className="font-mono tabular-nums">
                  {formatDateDisplay(billingSummary.expiresAt)}
                </span>
                . Full CRM access and all {billingSummary.totalAllowedStaff} seats remain operational through{' '}
                <span className="font-mono tabular-nums">
                  {formatDateDisplay(billingSummary.graceEndsAt)}
                </span>
                .
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100 dark:border-[#1E293B] text-xs">
              <div>
                <p className="text-slate-500 dark:text-slate-400">Activated</p>
                <p className="font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-0.5">
                  {formatDateDisplay(billingSummary.activatedAt)}
                </p>
              </div>
              <div>
                <p className="text-slate-500 dark:text-slate-400">Valid Until</p>
                <p className="font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-0.5">
                  {formatDateDisplay(billingSummary.expiresAt)}
                </p>
              </div>
              <div>
                <p className="text-slate-500 dark:text-slate-400">
                  {billingSummary.inGracePeriod ? 'Grace Left' : 'Days Left'}
                </p>
                <p className="font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-0.5">
                  {billingSummary.inGracePeriod
                    ? `${billingSummary.graceDaysRemaining ?? 1}d`
                    : billingSummary.daysRemaining !== null
                      ? `${Math.max(0, billingSummary.daysRemaining)}d`
                      : '—'}
                </p>
              </div>
            </div>
          </div>

          {/* 14-Day Self-Serve Instant Refund (Multi-Year passes only, Top-of-Queue enforced) */}
          {!isDemoPreview &&
            isCompanyAdmin &&
            (billingSummary.refundEligible || billingSummary.activePass?.refundBlockedReason) && (
              <div className="pt-3 border-t border-slate-100 dark:border-[#1E293B] space-y-2.5">
                {billingSummary.refundEligible ? (
                  refundConfirmTarget?.source !== 'summary' ? (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <p className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                        {SELF_SERVE_REFUND_WINDOW_DAYS}-Day Instant Refund eligible ·{' '}
                        {billingSummary.refundDaysRemaining ?? 0}d window remaining
                      </p>
                      <button
                        type="button"
                        data-testid="billing-open-refund-confirm"
                        onClick={() =>
                          setRefundConfirmTarget({
                            paymentId: billingSummary.lastPaymentId || undefined,
                            entitlementId:
                              billingSummary.activePass?.entitlementId &&
                              !billingSummary.activePass.entitlementId.startsWith('legacy_')
                                ? billingSummary.activePass.entitlementId
                                : undefined,
                            planName: billingSummary.planName,
                            source: 'summary',
                          })
                        }
                        className="h-9 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:border-red-300 hover:text-red-700 text-slate-700 dark:text-slate-100 text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                        <span>Instant Refund</span>
                      </button>
                    </div>
                  ) : (
                    <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg space-y-2.5">
                      <p className="text-xs text-red-900 dark:text-red-200">
                        Confirm instant full refund for <strong>{refundConfirmTarget.planName}</strong>? Only this pass is refunded—any other queued passes are recalculated automatically and separate Multi-Year extra seats stay preserved.
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={refundProcessing}
                          data-testid="billing-confirm-refund"
                          onClick={() => void handleConfirmRefund()}
                          className="h-9 px-3 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {refundProcessing ? 'Issuing Refund...' : 'Confirm Instant Refund'}
                        </button>
                        <button
                          type="button"
                          disabled={refundProcessing}
                          onClick={() => setRefundConfirmTarget(null)}
                          className="h-9 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] text-slate-700 dark:text-slate-100 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )
                ) : (
                  <p
                    data-testid="active-pass-refund-blocked"
                    className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums"
                  >
                    {billingSummary.activePass?.refundBlockedReason}
                  </p>
                )}
              </div>
            )}
        </div>

        {/* Card 2: Seat & Invite Allocation */}
        <div className="p-4 studio-card flex flex-col justify-between gap-3">
          <div className="space-y-2.5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">Seat &amp; Invite Allocation</p>
                <h3 className="text-base font-bold text-[#0F172A] dark:text-slate-100 font-display font-mono tabular-nums mt-0.5">
                  {invitedTotalCount} / {billingSummary.totalAllowedStaff} Staff Seats Used
                </h3>
              </div>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap shrink-0">
                Owner excluded
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2.5 pt-2 border-t border-slate-100 dark:border-[#1E293B] text-xs">
              <div>
                <p className="text-slate-500 dark:text-slate-400">Active Staff</p>
                <p className="font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-0.5">
                  {activeStaffCount}
                </p>
              </div>
              <div>
                <p className="text-slate-500 dark:text-slate-400">Pending Invites</p>
                <p className="font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-0.5">
                  {pendingInvitesCount}
                </p>
              </div>
              <div>
                <p className="text-slate-500 dark:text-slate-400">Open Slots</p>
                <p
                  className={`font-semibold font-mono tabular-nums mt-0.5 ${
                    billingSummary.excessSeatsCount > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  {billingSummary.remainingInviteSlots}
                </p>
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-[#1E293B] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
            <span className="font-mono tabular-nums">
              Base: {billingSummary.baseSeats} · Extra Add-On:{' '}
              {billingSummary.effectiveExtraSeats}
            </span>
            {onOpenTeamHubMembers && (
              <button
                type="button"
                onClick={() => onOpenTeamHubMembers()}
                className="text-blue-700 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 font-semibold whitespace-nowrap shrink-0 cursor-pointer text-left sm:text-right"
              >
                Manage Staff &amp; Invites &rarr;
              </button>
            )}
          </div>
        </div>
      </div>


      {/* Company Staff Read-Only Notice */}
      {isAuthenticated && !isDemoPreview && !isCompanyAdmin && (
        <div className="p-4 bg-slate-100 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl text-xs text-slate-700 dark:text-slate-300">
          Billing purchases, pass switches, and payment receipts are restricted to the{' '}
          <strong className="dark:text-slate-100">Company Admin</strong>. Contact your workspace admin to upgrade or renew your pass.
        </div>
      )}

      {/* Pass Selection & Standalone Extra Seats Section */}
      {(!isAuthenticated || isDemoPreview || isCompanyAdmin) && (
        <section className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                Select a Workspace Pass
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Each pass purchases strictly the base pass &amp; duration. Add extra staff seats separately below whenever needed.
              </p>
            </div>
          </div>

          {!isDemoPreview && isCompanyAdmin && billingSummary.isPlanActive && (
            <div className="p-3.5 studio-card">
              <label className="flex items-start gap-2.5 text-xs text-[#0F172A] dark:text-slate-100 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="billing-override-current-pass-checkbox"
                  checked={overrideCurrentPassOnCheckout}
                  onChange={(e) => setOverrideCurrentPassOnCheckout(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 dark:border-slate-600 text-blue-600 focus:ring-blue-500"
                />
                <span>
                  <strong className="font-semibold text-[#0F172A] dark:text-slate-100">
                    Activate next pass immediately (Override current {billingSummary.planName})
                  </strong>
                  <span className="block text-[#475569] dark:text-slate-400 mt-0.5">
                    {overrideCurrentPassOnCheckout
                      ? 'Clicking Get Pass on any card will mark your current active pass Overridden and activate the new pass immediately upon checkout.'
                      : 'Default: Clicking Get Pass queues the new pass cleanly after your current pass (and any scheduled passes) without changing active seats early.'}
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
                data-testid={`billing-plan-card-${customPassPlan.id}`}
                className="studio-card p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              >
                <div className="flex flex-col sm:flex-row sm:items-center gap-4 min-w-0">
                  <div className="shrink-0 sm:min-w-[160px]">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                        {customPassPlan.name}
                      </h4>
                      {isCurrent && (
                        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                          · Current
                        </span>
                      )}
                    </div>
                    <div className="flex items-baseline gap-1.5 mt-1">
                      <span className="text-2xl font-bold font-mono tabular-nums text-[#0F172A] dark:text-slate-100">
                        ${customPassPlan.price}
                      </span>
                      <span className="text-xs text-[#64748B] dark:text-slate-400">
                        {customPassPlan.billingLabel}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1.5 min-w-0 sm:border-l sm:border-[rgba(15,23,42,0.08)] dark:sm:border-[#1E293B] sm:pl-4">
                    <p className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                      You + {customPassPlan.seats} Staff Invites · {customPassPlan.description}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#475569] dark:text-slate-400">
                      <span className="inline-flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        Owner excluded from seat cap
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        Full BYOS cloud sync &amp; Veylo AI (5 Admin lifetime free requests included)
                      </span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={loadingTarget !== null}
                  data-testid={`billing-choose-${customPassPlan.id}`}
                  onClick={() => void handleDirectPlanCheckout(customPassPlan)}
                  className={`studio-press h-10 px-4 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                    isCurrent
                      ? 'bg-[#F1F5F9] dark:bg-[#161F30] hover:bg-slate-200 dark:hover:bg-slate-700 text-[#0F172A] dark:text-slate-100'
                      : 'bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 text-white'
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

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {multiYearPlans.map((plan) => {
              const isCurrent =
                billingSummary.isPlanActive && billingSummary.planId === plan.id;
              return (
                <div
                  key={plan.id}
                  data-testid={`billing-plan-card-${plan.id}`}
                  className={`rounded-xl p-5 flex flex-col justify-between gap-4 border bg-white dark:bg-[#0F1623] ${
                    plan.popular
                      ? 'border-[#2563EB] dark:border-blue-500'
                      : 'border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                  }`}
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
                        {plan.name}
                      </h4>
                      {plan.popular ? (
                        <span className="text-xs font-semibold text-blue-700 dark:text-blue-400 whitespace-nowrap shrink-0">
                          Recommended
                        </span>
                      ) : isCurrent ? (
                        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap shrink-0">
                          Current
                        </span>
                      ) : null}
                    </div>

                    <div>
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          ${plan.price}
                        </span>
                        {plan.monthlyEquiv && (
                          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            ({plan.monthlyEquiv})
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {(plan.id === 'growth' || plan.id === 'enterprise' || plan.billingLabel === '3 Years' || plan.billingLabel === '4 Years'
                          ? '2 Years'
                          : plan.billingLabel)} · One-time pass
                      </p>
                      <p className="text-xs font-semibold text-slate-800 dark:text-slate-200 mt-2 font-mono tabular-nums">
                        You + {plan.seats} Staff Invites
                      </p>
                    </div>

                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      {plan.description}
                    </p>

                    <ul className="space-y-1.5 text-xs text-slate-700 dark:text-slate-300 pt-1">
                      <li className="flex items-center gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span>{plan.durationDays} days · No auto-renew</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span>14-day instant self-serve refund</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span>Owner excluded from seats</span>
                      </li>
                    </ul>
                  </div>

                  <button
                    type="button"
                    disabled={loadingTarget !== null}
                    data-testid={`billing-choose-${plan.id}`}
                    onClick={() => void handleDirectPlanCheckout(plan)}
                    className={`studio-press w-full h-10 px-3 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                      plan.popular
                        ? 'bg-[#2563EB] hover:bg-[#1D4ED8] text-white'
                        : isCurrent
                          ? 'bg-[#F1F5F9] dark:bg-[#161F30] hover:bg-slate-200 dark:hover:bg-slate-700 text-[#0F172A] dark:text-slate-100'
                          : 'bg-[#0B1120] dark:bg-[#161F30] dark:border dark:border-[#1E293B] hover:bg-[#1E293B] dark:hover:bg-slate-700 text-white'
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

          {/* Standalone Extra Seats Add-On Card (Strictly Separate Transaction From Pass Purchases) */}
          {!isDemoPreview && billingSummary.isPlanActive && isCompanyAdmin && (
            <div className="p-5 studio-card space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                    Extra Seat Add-On Packs (
                    {activeWorkspaceCycle === '30d' ? '30-Day Rate' : 'Multi-Year Rate'})
                  </h4>
                  <p className="text-xs text-[#475569] dark:text-slate-400">
                    Separate add-on checkout. Seats bind strictly to your{' '}
                    <strong className="dark:text-slate-200">
                      {effectiveSeatCategory === 'monthly'
                        ? '30-Day Monthly'
                        : '1–2 Year Multi-Year'}
                    </strong>{' '}
                    pass window{categoryPoolExpiresAt ? ` (ends ${formatDateDisplay(categoryPoolExpiresAt)})` : ''} with no cross-category carryover.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="billing-standalone-seats-checkout"
                  disabled={loadingTarget !== null}
                  onClick={() => void handleCheckoutExtraSeats()}
                  className="studio-press h-10 px-4 bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold font-mono tabular-nums rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {loadingTarget === 'extra_seats'
                    ? 'Redirecting...'
                    : `Buy ${standaloneBreakdown.grantedSeats} Extra ${standaloneBreakdown.grantedSeats === 1 ? 'Seat' : 'Seats'} ($${standaloneBreakdown.formattedTotal})`}
                </button>
              </div>

              {availableCategories.length > 1 && (
                <div className="p-3 studio-card-subtle flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[#475569] dark:text-slate-300">
                    Apply extra seats to pass category:
                  </span>
                  <div className="studio-segmented shrink-0">
                    <button
                      type="button"
                      data-testid="extra-seat-category-monthly"
                      onClick={() => setSelectedSeatCategory('monthly')}
                      className={`h-7 px-3 rounded-[6px] font-semibold cursor-pointer whitespace-nowrap transition-colors ${
                        effectiveSeatCategory === 'monthly'
                          ? 'bg-[#0B1120] dark:bg-blue-600 text-white'
                          : 'text-[#475569] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                      }`}
                    >
                      30-Day Pass ($1/$3.50/$6)
                    </button>
                    <button
                      type="button"
                      data-testid="extra-seat-category-multi"
                      onClick={() => setSelectedSeatCategory('multi_year')}
                      className={`h-7 px-3 rounded-[6px] font-semibold cursor-pointer whitespace-nowrap transition-colors ${
                        effectiveSeatCategory === 'multi_year'
                          ? 'bg-[#0B1120] dark:bg-blue-600 text-white'
                          : 'text-[#475569] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                      }`}
                    >
                      Multi-Year Pass ($3.99/$14.99/$26.99)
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
                testIdPrefix="billing-standalone-seat"
                onChange={setStandaloneExtraSeats}
                onCheckout={() => void handleCheckoutExtraSeats()}
                onStartCheckout={onStartCheckout}
                isCheckingOut={loadingTarget === 'extra_seats'}
                workspaceId={workspace?.id}
                planTier={
                  targetSeatPass?.planKey && targetSeatPass.planKey !== 'unactivated'
                    ? targetSeatPass.planKey
                    : effectiveSeatCategory === 'monthly'
                      ? 'custom'
                      : billingSummary.planId === 'unactivated'
                        ? 'starter'
                        : billingSummary.planId
                }
                targetEntitlementId={targetSeatPass?.entitlementId}
              />
            </div>
          )}
        </section>
      )}

      {/* Compact Current & Queued Passes Panel (Directly Below Extra Seats) */}
      {!isDemoPreview && isAuthenticated && (
        <section
          id="current-and-queued-passes-panel"
          data-testid="current-and-queued-passes-panel"
          className="studio-card overflow-hidden"
        >
          <div className="px-5 py-3.5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                Current &amp; Queued Passes
              </h3>
              <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                Active pass sits at the top. Queued passes start sequentially in order; only the top pass in your queue can be refunded while newer passes sit ahead of it.
              </p>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <span className="text-xs font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                {billingSummary.activePass ? '1 active' : '0 active'} ·{' '}
                {billingSummary.scheduledQueue.length} queued
              </span>
              {!isDemoPreview && (onSyncEntitlements || onRefreshBilling) && (
                <button
                  type="button"
                  data-testid="refresh-passes-btn"
                  disabled={refreshingPasses}
                  onClick={() => void handleRefreshPasses()}
                  className="studio-press h-7 px-2.5 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-slate-800 disabled:opacity-50 text-[#475569] dark:text-slate-200 text-[11px] font-medium rounded-lg inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingPasses ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              )}
            </div>
          </div>

          {!billingSummary.activePass && billingSummary.scheduledQueue.length === 0 ? (
            <div className="p-5 text-xs text-[#64748B] dark:text-slate-400">
              No active or queued passes on this workspace. Select any 30-Day or Multi-Year pass above to activate CRM editing, BYOS sync, and team seats.
            </div>
          ) : (
            <div data-testid="scheduled-pass-queue-card" className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
              {billingSummary.activePass && (() => {
                const active = billingSummary.activePass;
                const isGiveaway = active.kind === 'admin_grant';
                const isPanelRefundConfirming =
                  refundConfirmTarget?.source === 'panel' &&
                  (!refundConfirmTarget.entitlementId ||
                    refundConfirmTarget.entitlementId === active.entitlementId);
                return (
                  <div
                    key={active.entitlementId}
                    data-testid={`active-pass-row-${active.entitlementId}`}
                    className="p-4 sm:px-5 space-y-2.5 bg-emerald-50/20 dark:bg-emerald-950/20"
                  >
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`text-xs font-semibold ${
                              active.inGracePeriod ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'
                            }`}
                          >
                            {active.inGracePeriod ? 'Grace Window' : 'Active'}
                          </span>
                          <span className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                            {active.planName}
                          </span>
                          {isGiveaway && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                              <Gift className="w-3 h-3 shrink-0" />
                              Free Giveaway
                            </span>
                          )}
                          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            · {active.billingCategory === 'monthly' ? '30-Day Monthly' : 'Multi-Year'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                          Valid Until {formatDateDisplay(active.expiresAt)} · {active.baseSeats} base
                          {active.extraSeats > 0 ? ` + ${active.extraSeats} extra` : ''} seats (
                          {active.totalSeats} total)
                        </p>
                      </div>

                      {isCompanyAdmin && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {active.refundEligible && !isPanelRefundConfirming ? (
                            <button
                              type="button"
                              data-testid="panel-refund-active-pass-btn"
                              disabled={refundProcessing || overrideProcessingId !== null}
                              onClick={() => {
                                setOverrideConfirmId(null);
                                setRefundConfirmTarget({
                                  paymentId: active.paymentId || undefined,
                                  entitlementId: active.entitlementId.startsWith('legacy_')
                                    ? undefined
                                    : active.entitlementId,
                                  planName: active.planName,
                                  source: 'panel',
                                });
                              }}
                              className="h-8 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:border-red-300 hover:text-red-700 text-slate-700 dark:text-slate-100 text-xs font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                            >
                              14-Day Refund ({active.refundDaysRemaining ?? 0}d left)
                            </button>
                          ) : active.refundBlockedReason ? (
                            <span
                              data-testid="panel-active-refund-blocked"
                              className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                            >
                              {active.refundBlockedReason}
                            </span>
                          ) : null}
                        </div>
                      )}
                    </div>

                    {isPanelRefundConfirming && refundConfirmTarget && (
                      <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg space-y-2">
                        <p className="text-xs text-red-900 dark:text-red-200">
                          Confirm instant full refund for <strong>{active.planName}</strong>?
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={refundProcessing}
                            data-testid="billing-confirm-refund"
                            onClick={() => void handleConfirmRefund()}
                            className="h-8 px-3 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-semibold rounded-md cursor-pointer"
                          >
                            {refundProcessing ? 'Issuing Refund...' : 'Confirm Refund'}
                          </button>
                          <button
                            type="button"
                            disabled={refundProcessing}
                            onClick={() => setRefundConfirmTarget(null)}
                            className="h-8 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-slate-100 text-xs font-medium rounded-md cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {billingSummary.scheduledQueue.map((item, idx) => {
                const isGiveaway = item.kind === 'admin_grant';
                const isOverrideConfirming = overrideConfirmId === item.entitlementId;
                const isRefundConfirming =
                  refundConfirmTarget?.source === 'queue' &&
                  refundConfirmTarget.entitlementId === item.entitlementId;
                const closedAheadCount = (billingSummary.activePass ? 1 : 0) + idx;
                return (
                  <div
                    key={item.entitlementId}
                    data-testid={`queued-pass-row-${item.entitlementId}`}
                    className="p-4 sm:px-5 space-y-2.5"
                  >
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-[#1D4ED8] dark:text-blue-400">
                            Queued
                          </span>
                          <span className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                            {item.planName}
                          </span>
                          {isGiveaway && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                              <Gift className="w-3 h-3 shrink-0" />
                              Free Giveaway
                            </span>
                          )}
                          <span className="text-xs font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                            · {item.billingCategory === 'monthly' ? '30-Day Monthly' : 'Multi-Year'}
                          </span>
                        </div>
                        <p className="text-xs text-[#475569] dark:text-slate-400 font-mono tabular-nums">
                          Starts {formatDateDisplay(item.startsAt)} &rarr; Ends{' '}
                          {formatDateDisplay(item.expiresAt)} · {item.baseSeats} base
                          {item.extraSeats > 0 ? ` + ${item.extraSeats} extra` : ''} seats (Locked until start)
                        </p>
                      </div>

                      {isCompanyAdmin && (
                        <div className="flex flex-col sm:flex-row sm:items-center gap-2 shrink-0">
                          <div className="flex items-center sm:justify-end min-w-0">
                            {item.refundEligible && !isRefundConfirming ? (
                              <button
                                type="button"
                                data-testid={`refund-queued-pass-btn-${item.entitlementId}`}
                                disabled={refundProcessing || overrideProcessingId !== null}
                                onClick={() => {
                                  setOverrideConfirmId(null);
                                  setRefundConfirmTarget({
                                    paymentId: item.paymentId,
                                    entitlementId: item.entitlementId,
                                    planName: item.planName,
                                    source: 'queue',
                                  });
                                }}
                                className="studio-press h-8 px-3 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:border-red-300 hover:text-red-700 text-[#475569] dark:text-slate-200 text-xs font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                              >
                                14-Day Refund ({item.refundDaysRemaining ?? 0}d left)
                              </button>
                            ) : item.refundBlockedReason ? (
                              <span
                                data-testid={`queued-refund-blocked-${item.entitlementId}`}
                                className="text-[11px] font-mono tabular-nums text-[#64748B] dark:text-slate-400 whitespace-nowrap"
                              >
                                {item.refundBlockedReason}
                              </span>
                            ) : null}
                          </div>
                          <div className="sm:w-[196px] sm:flex sm:justify-end shrink-0">
                            {onOverridePass && !isOverrideConfirming && (
                              <button
                                type="button"
                                data-testid={`override-pass-btn-${item.entitlementId}`}
                                disabled={overrideProcessingId !== null || refundProcessing}
                                onClick={() => {
                                  setRefundConfirmTarget(null);
                                  setOverrideConfirmId(item.entitlementId);
                                }}
                                className="studio-press h-8 px-3 bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg whitespace-nowrap cursor-pointer"
                              >
                                Activate Now (Override)
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {isOverrideConfirming && (
                      <div
                        data-testid={`override-confirm-${item.entitlementId}`}
                        className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg space-y-2"
                      >
                        <p className="text-xs text-slate-800 dark:text-slate-200">
                          Activating this pass now will immediately close{' '}
                          <strong className="font-mono tabular-nums">{closedAheadCount}</strong>{' '}
                          active/queued pass(es) ahead of it. Category extra seats remain pooled for matching passes, and{' '}
                          <strong>{item.planName}</strong> will activate now with{' '}
                          <span className="font-mono tabular-nums">{item.baseSeats}</span> base seats
                          {item.extraSeats > 0 ? (
                            <>
                              {' '}
                              and <span className="font-mono tabular-nums">{item.extraSeats}</span>{' '}
                              pooled extra seats
                            </>
                          ) : null}
                          .
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={overrideProcessingId !== null}
                            data-testid={`confirm-override-pass-${item.entitlementId}`}
                            onClick={() => void handleConfirmOverride(item.entitlementId)}
                            className="h-8 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold rounded-md cursor-pointer"
                          >
                            {overrideProcessingId === item.entitlementId
                              ? 'Activating...'
                              : 'Confirm Immediate Activation'}
                          </button>
                          <button
                            type="button"
                            disabled={overrideProcessingId !== null}
                            onClick={() => setOverrideConfirmId(null)}
                            className="h-8 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-slate-100 text-xs font-medium rounded-md cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {isRefundConfirming && refundConfirmTarget && (
                      <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-lg space-y-2">
                        <p className="text-xs text-red-900 dark:text-red-200">
                          Confirm instant full refund for queued <strong>{item.planName}</strong>? Your current active pass and separately purchased Multi-Year seats remain untouched.
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={refundProcessing}
                            data-testid="billing-confirm-refund"
                            onClick={() => void handleConfirmRefund()}
                            className="h-8 px-3 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-semibold rounded-md cursor-pointer"
                          >
                            {refundProcessing ? 'Issuing Refund...' : 'Confirm Refund'}
                          </button>
                          <button
                            type="button"
                            disabled={refundProcessing}
                            onClick={() => setRefundConfirmTarget(null)}
                            className="h-8 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-slate-100 text-xs font-medium rounded-md cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Side-by-Side 2-Column History: Left Payment History | Right Pack Override History */}
      {!isDemoPreview && isAuthenticated && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {/* Left Panel: Payment History */}
          <section
            data-testid="payment-history-card"
            className="studio-card overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Receipt className="w-4 h-4 text-[#64748B] dark:text-slate-400 shrink-0" />
                <h3 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                  Payment History
                </h3>
              </div>
              <span className="text-xs text-[#64748B] dark:text-slate-400 font-mono tabular-nums">
                {paymentHistoryItems.length}{' '}
                {paymentHistoryItems.length === 1 ? 'record' : 'records'}
              </span>
            </div>

            {!isCompanyAdmin ? (
              <div className="p-5 text-xs text-[#475569] dark:text-slate-400">
                Payment receipts, gifted passes, and billing ledger entries are visible only to the workspace Company Admin.
              </div>
            ) : paymentHistoryItems.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#64748B] dark:text-slate-400">
                No completed pass purchases, extra seat add-ons, gifted passes, or refunds recorded yet.
              </div>
            ) : (
              <>
                {refundConfirmTarget?.source === 'ledger' && (
                  <div className="px-5 py-3 bg-red-50 dark:bg-red-950/40 border-b border-red-200 dark:border-red-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <p className="text-xs text-red-900 dark:text-red-200">
                      Confirm instant full refund for <strong>{refundConfirmTarget.planName}</strong>? Only this pass is refunded and any prior eligible passes remain intact.
                    </p>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={refundProcessing}
                        data-testid="billing-confirm-refund"
                        onClick={() => void handleConfirmRefund()}
                        className="studio-press h-8 px-3 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-semibold rounded-lg cursor-pointer"
                      >
                        {refundProcessing ? 'Issuing Refund...' : 'Confirm Instant Refund'}
                      </button>
                      <button
                        type="button"
                        disabled={refundProcessing}
                        onClick={() => setRefundConfirmTarget(null)}
                        className="studio-press h-8 px-3 bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] text-[#475569] dark:text-slate-200 text-xs font-medium rounded-lg cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#F4F7FA] dark:bg-[#161F30] shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_#1E293B] text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                        <th className="py-2.5 px-4 whitespace-nowrap">Date</th>
                        <th className="py-2.5 px-4">Description</th>
                        <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                        <th className="py-2.5 px-4 whitespace-nowrap text-right">Amount</th>
                        <th className="py-2.5 px-4 whitespace-nowrap text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
                      {paymentHistoryItems.map((pay) => {
                        const isGranted = pay.kind === 'admin_grant' || pay.status === 'granted';
                        const matchedPass =
                          [billingSummary.activePass, ...billingSummary.scheduledQueue]
                            .filter((x): x is NonNullable<typeof x> => Boolean(x))
                            .find(
                              (p) =>
                                (pay.entitlementId && p.entitlementId === pay.entitlementId) ||
                                (pay.paymentId && p.paymentId === pay.paymentId)
                            ) ?? null;
                        const rowRefundEligible = Boolean(
                          !isGranted &&
                            pay.kind === 'plan' &&
                            pay.status === 'succeeded' &&
                            matchedPass?.refundEligible
                        );
                        return (
                          <tr key={pay.id} className="hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] transition-colors">
                            <td className="py-3 px-4 font-mono tabular-nums text-[#475569] dark:text-slate-400 whitespace-nowrap align-top">
                              {formatDateDisplay(pay.createdAt)}
                            </td>
                            <td className="py-3 px-4 text-[#0F172A] dark:text-slate-100 font-medium align-top">
                              <div className="flex items-center gap-2 flex-wrap">
                                {isGranted && (
                                  <Gift className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                )}
                                <span>
                                  {pay.planName || pay.tier}
                                  {pay.extraSeatsGranted ? ` (+${pay.extraSeatsGranted} seats)` : ''}
                                </span>
                              </div>
                              <p className="text-[11px] text-[#94A3B8] dark:text-slate-400 font-mono mt-0.5 truncate max-w-[220px]">
                                {pay.paymentId || pay.id}
                              </p>
                              {pay.reason && (
                                <p className="text-[11px] text-[#64748B] dark:text-slate-400 mt-0.5 font-normal">
                                  {pay.reason}
                                </p>
                              )}
                            </td>
                            <td className="py-3 px-4 whitespace-nowrap align-top">
                              {isGranted ? (
                                <span
                                  data-testid="payment-status-granted"
                                  className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold"
                                >
                                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                  <span>Granted</span>
                                </span>
                              ) : (
                                <span
                                  className={`font-semibold ${
                                    pay.status === 'refunded'
                                      ? 'text-red-700 dark:text-red-400'
                                      : pay.status === 'failed'
                                        ? 'text-amber-700 dark:text-amber-400'
                                        : 'text-emerald-700 dark:text-emerald-400'
                                  }`}
                                >
                                  {pay.status === 'refunded'
                                    ? pay.kind === 'refund'
                                      ? 'Refunded'
                                      : 'Paid (Refunded)'
                                    : pay.status === 'succeeded'
                                      ? 'Paid'
                                      : pay.status}
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-4 font-mono tabular-nums font-semibold text-[#0F172A] dark:text-slate-100 text-right whitespace-nowrap align-top">
                              {isGranted
                                ? '$0.00 (Gifted)'
                                : formatPaymentAmount(pay.amountCents, pay.currency)}
                            </td>
                            <td className="py-3 px-4 text-right whitespace-nowrap align-top">
                              {rowRefundEligible && matchedPass ? (
                                <button
                                  type="button"
                                  data-testid={`ledger-refund-btn-${pay.paymentId || pay.id}`}
                                  disabled={refundProcessing}
                                  onClick={() => {
                                    setOverrideConfirmId(null);
                                    setRefundConfirmTarget({
                                      paymentId: pay.paymentId || pay.id,
                                      entitlementId: matchedPass.entitlementId,
                                      planName: pay.planName || pay.tier,
                                      source: 'ledger',
                                    });
                                  }}
                                  className="studio-press h-7 px-2.5 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:border-red-300 hover:text-red-700 text-[#475569] dark:text-slate-200 text-[11px] font-semibold rounded-lg cursor-pointer"
                                >
                                  Refund
                                </button>
                              ) : !isGranted &&
                                pay.kind === 'plan' &&
                                pay.status === 'succeeded' &&
                                matchedPass?.refundBlockedReason ? (
                                <span
                                  title={matchedPass.refundBlockedReason}
                                  className="text-[11px] font-mono text-[#94A3B8] dark:text-slate-400"
                                >
                                  {matchedPass.refundSuperseded
                                    ? 'Blocked · superseded'
                                    : 'Blocked · newer queued'}
                                </span>
                              ) : (
                                <span className="text-[#94A3B8] dark:text-slate-500">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>

          {/* Right Panel: Pack Override History */}
          <section
            data-testid="pack-override-history-card"
            className="studio-card overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-[#64748B] dark:text-slate-400 shrink-0" />
                <h3 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                  Pack Override History
                </h3>
              </div>
              <span className="text-xs text-[#64748B] dark:text-slate-400 font-mono tabular-nums">
                {overrideHistoryItems.length}{' '}
                {overrideHistoryItems.length === 1 ? 'override' : 'overrides'}
              </span>
            </div>

            {!isCompanyAdmin ? (
              <div className="p-5 text-xs text-[#475569] dark:text-slate-400">
                Pass override history is visible only to the workspace Company Admin.
              </div>
            ) : overrideHistoryItems.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#64748B] dark:text-slate-400">
                No passes have been overridden early. Queued passes start sequentially unless activated immediately.
              </div>
            ) : (
              <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
                {overrideHistoryItems.map((ov) => (
                  <div
                    key={ov.id}
                    data-testid={`override-history-row-${ov.id}`}
                    className="p-4 sm:px-5 space-y-2 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] transition-colors"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 font-display truncate">
                          {ov.closedPassName}
                        </p>
                        <p className="text-xs text-[#475569] dark:text-slate-400 mt-0.5">
                          Superseded by{' '}
                          <strong className="font-semibold text-[#0F172A] dark:text-slate-200">
                            {ov.supersedingPassName}
                          </strong>
                        </p>
                      </div>
                      <span
                        data-testid="payment-status-overridden"
                        className="text-[11px] font-semibold text-[#64748B] dark:text-slate-400 shrink-0"
                      >
                        Overridden
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums pt-0.5">
                      <span>
                        {ov.seatsClosed} {ov.seatsClosed === 1 ? 'seat' : 'seats'} closed
                      </span>
                      <span>{formatOverrideTimestamp(ov.timestamp)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {isCompanyAdmin && (
        <section
          data-testid="billing-ai-packs-card"
          className="bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] p-5 flex flex-wrap items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3 min-w-0">
            <Sparkles className="w-5 h-5 text-[#2563EB] dark:text-[#3B82F6] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC]">
                Veylo AI Request Packs (One-Time Top-Ups)
              </h3>
              <p className="text-xs text-[#475569] dark:text-[#94A3B8] leading-relaxed">
                Purchase non-expiring AI request packs ({getClientAiCreditPacks().map((p) => `$${p.priceUsd} / ${p.requests}`).join(' · ')}) and assign them directly to your account or individual staff wallets.
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="billing-open-ai-packs-btn"
            onClick={() => setShowAiTopUp(true)}
            className="h-9 px-4 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Buy AI Requests</span>
          </button>
        </section>
      )}

      {showAiTopUp && isCompanyAdmin && (
        <AiTopUpModal
          isAdmin={isCompanyAdmin}
          currentUid={auth?.currentUser?.uid || ''}
          members={workspaceMembers}
          onClose={() => setShowAiTopUp(false)}
        />
      )}
    </div>
  );
};
