import {
  EnvRecord,
  getDynamicPricing,
  readPositiveIntEnv,
  readPricingEnvRaw,
} from '../config/pricingConfig.ts';

export type BillingTierId = 'starter' | 'team' | 'growth' | 'enterprise' | 'custom';
export type WorkspacePlanId = 'unactivated' | BillingTierId;
export type WorkspaceLicenseStatus =
  | 'unactivated'
  | 'active'
  | 'expired'
  | 'suspended'
  | 'refunded';

export type ExtraSeatPackCount = 1 | 5 | 10;
export type ExtraSeatBillingCycle = '30d' | 'multi-year';

export const SELF_SERVE_REFUND_WINDOW_DAYS = 14;
export const SELF_SERVE_REFUND_WINDOW_MS = SELF_SERVE_REFUND_WINDOW_DAYS * 86_400_000;

export interface PlanConfig {
  id: BillingTierId;
  name: string;
  price: string;
  monthlyEquiv?: string;
  billingLabel: string;
  seats: number;
  durationDays: number;
  popular?: boolean;
  dodoProductId: string;
  description: string;
}

function formatMonthlyEquiv(priceRaw: string, durationDays: number): string | undefined {
  if (durationDays < 180) return undefined;
  const priceNum = Number(priceRaw);
  if (!Number.isFinite(priceNum) || priceNum <= 0) return undefined;
  const months = Math.max(1, Math.round(durationDays / 30.4167));
  return `$${(priceNum / months).toFixed(2)}/mo`;
}

export interface ExtraSeatsAddonConfig {
  count: number;
  price: string;
  dodoProductId: string;
}

export interface ExtraSeatPackConfig {
  count: ExtraSeatPackCount;
  price: string;
  dodoProductId: string;
  billingCycle: ExtraSeatBillingCycle;
  syncName: string;
}

export interface WorkspaceBillingSummary {
  planId: WorkspacePlanId;
  planName: string;
  rawStatus: WorkspaceLicenseStatus;
  effectiveStatus: WorkspaceLicenseStatus;
  isPlanActive: boolean;
  isMultiYearPass: boolean;
  expiresAt: Date | null;
  daysRemaining: number | null;
  baseSeats: number;
  extraSeats: number;
  effectiveExtraSeats: number;
  totalAllowedStaff: number;
  activeStaffCount: number;
  pendingInvitesCount: number;
  remainingInviteSlots: number;
  activatedAt: Date | null;
  lastPaymentId: string | null;
  refundEligible: boolean;
  refundDeadline: Date | null;
  refundDaysRemaining: number | null;
}

export function normalizeSeatBillingCycle(
  raw: unknown
): ExtraSeatBillingCycle | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim().toLowerCase();
  if (val === '30d' || val === 'monthly') return '30d';
  if (val === 'multi-year' || val === 'lifetime') return 'multi-year';
  return undefined;
}

export function getClientPlanCatalog(envOverride?: EnvRecord): {
  plans: PlanConfig[];
  extraSeats: ExtraSeatsAddonConfig;
} {
  const pricing = getDynamicPricing(envOverride);

  const plans: PlanConfig[] = [
    {
      id: 'custom',
      name: readPricingEnvRaw(['VITE_PLAN_CUSTOM_NAME'], envOverride) || '30-Day Pass',
      price: pricing.plans.custom30d,
      billingLabel:
        readPricingEnvRaw(['VITE_PLAN_CUSTOM_BILLING'], envOverride) ||
        '30 Days (No Auto-Renew)',
      seats: readPositiveIntEnv(['VITE_PLAN_CUSTOM_SEATS'], 5, envOverride),
      durationDays: readPositiveIntEnv(['DODO_DAYS_CUSTOM'], 30, envOverride),
      dodoProductId: readPricingEnvRaw(['DODO_PRODUCT_CUSTOM'], envOverride),
      description: 'Flexible 30-day workspace pass with no automatic renewal.',
    },
    {
      id: 'starter',
      name: readPricingEnvRaw(['VITE_PLAN_STARTER_NAME'], envOverride) || 'Starter Pass',
      price: pricing.plans.starter1y,
      monthlyEquiv: formatMonthlyEquiv(
        pricing.plans.starter1y,
        readPositiveIntEnv(['DODO_DAYS_STARTER'], 365, envOverride)
      ),
      billingLabel:
        readPricingEnvRaw(['VITE_PLAN_STARTER_BILLING'], envOverride) || '1 Year',
      seats: readPositiveIntEnv(['VITE_PLAN_STARTER_SEATS'], 3, envOverride),
      durationDays: readPositiveIntEnv(['DODO_DAYS_STARTER'], 365, envOverride),
      dodoProductId: readPricingEnvRaw(['DODO_PRODUCT_STARTER'], envOverride),
      description: 'Solo founder + initial sales reps with full 1-year BYOS cloud sync.',
    },
    {
      id: 'team',
      name: readPricingEnvRaw(['VITE_PLAN_TEAM_NAME'], envOverride) || 'Small Team Pass',
      price: pricing.plans.team2y,
      monthlyEquiv: formatMonthlyEquiv(
        pricing.plans.team2y,
        readPositiveIntEnv(['DODO_DAYS_TEAM'], 730, envOverride)
      ),
      billingLabel:
        readPricingEnvRaw(['VITE_PLAN_TEAM_BILLING'], envOverride) || '2 Years',
      seats: readPositiveIntEnv(['VITE_PLAN_TEAM_SEATS'], 10, envOverride),
      durationDays: readPositiveIntEnv(['DODO_DAYS_TEAM'], 730, envOverride),
      popular: true,
      dodoProductId: readPricingEnvRaw(['DODO_PRODUCT_TEAM'], envOverride),
      description: 'Most popular for growing revenue teams and multi-pipeline operations.',
    },
    {
      id: 'growth',
      name:
        readPricingEnvRaw(['VITE_PLAN_GROWTH_NAME'], envOverride) ||
        'Growing Company Pass',
      price: pricing.plans.growing3y,
      monthlyEquiv: formatMonthlyEquiv(
        pricing.plans.growing3y,
        readPositiveIntEnv(['DODO_DAYS_GROWTH'], 730, envOverride)
      ),
      billingLabel: (() => {
        const raw = readPricingEnvRaw(['VITE_PLAN_GROWTH_BILLING'], envOverride);
        return raw === '3 Years' || raw === '4 Years' || !raw ? '2 Years' : raw;
      })(),
      seats: readPositiveIntEnv(['VITE_PLAN_GROWTH_SEATS'], 30, envOverride),
      durationDays: readPositiveIntEnv(['DODO_DAYS_GROWTH'], 730, envOverride),
      dodoProductId: readPricingEnvRaw(['DODO_PRODUCT_GROWTH'], envOverride),
      description: 'Department-scale visibility controls, automations, and analytics.',
    },
    {
      id: 'enterprise',
      name:
        readPricingEnvRaw(['VITE_PLAN_ENTERPRISE_NAME'], envOverride) ||
        'Enterprise Pass',
      price: pricing.plans.enterprise4y,
      monthlyEquiv: formatMonthlyEquiv(
        pricing.plans.enterprise4y,
        readPositiveIntEnv(['DODO_DAYS_ENTERPRISE'], 730, envOverride)
      ),
      billingLabel: (() => {
        const raw = readPricingEnvRaw(['VITE_PLAN_ENTERPRISE_BILLING'], envOverride);
        return raw === '3 Years' || raw === '4 Years' || !raw ? '2 Years' : raw;
      })(),
      seats: readPositiveIntEnv(['VITE_PLAN_ENTERPRISE_SEATS'], 100, envOverride),
      durationDays: readPositiveIntEnv(['DODO_DAYS_ENTERPRISE'], 730, envOverride),
      dodoProductId: readPricingEnvRaw(['DODO_PRODUCT_ENTERPRISE'], envOverride),
      description: 'High-volume multi-team workspace with 2-year capacity lock.',
    },
  ];

  const extraSeats: ExtraSeatsAddonConfig = {
    count: Math.max(1, readPositiveIntEnv(['VITE_ADDON_SEATS_COUNT'], 5, envOverride)),
    price: pricing.seatsMultiYear.pack5,
    dodoProductId: readPricingEnvRaw(
      ['DODO_PRODUCT_EXTRA_SEATS', 'DODO_PRODUCT_SEAT_MULTI_5', 'DODO_PRODUCT_LIFETIME_ADDON_5'],
      envOverride
    ),
  };

  return { plans, extraSeats };
}

export function getServerPlanConfig(
  tier: BillingTierId,
  envOverride?: EnvRecord
): PlanConfig | null {
  const { plans } = getClientPlanCatalog(envOverride);
  return plans.find((p) => p.id === tier) ?? null;
}

export function getServerExtraSeatsConfig(envOverride?: EnvRecord): ExtraSeatsAddonConfig {
  return getClientPlanCatalog(envOverride).extraSeats;
}

export function getPlanAwareExtraSeatPacks(
  cycle: ExtraSeatBillingCycle,
  envOverride?: EnvRecord
): ExtraSeatPackConfig[] {
  const pricing = getDynamicPricing(envOverride);

  if (cycle === '30d') {
    return [
      {
        count: 1,
        price: pricing.seats30d.pack1,
        dodoProductId: readPricingEnvRaw(
          ['DODO_PRODUCT_SEAT_30D_1', 'DODO_PRODUCT_MONTHLY_ADDON_1'],
          envOverride
        ),
        billingCycle: '30d',
        syncName: '30-Day +1 Extra Staff Seat',
      },
      {
        count: 5,
        price: pricing.seats30d.pack5,
        dodoProductId: readPricingEnvRaw(
          ['DODO_PRODUCT_SEAT_30D_5', 'DODO_PRODUCT_MONTHLY_ADDON_5'],
          envOverride
        ),
        billingCycle: '30d',
        syncName: '30-Day +5 Extra Staff Seats',
      },
      {
        count: 10,
        price: pricing.seats30d.pack10,
        dodoProductId: readPricingEnvRaw(
          ['DODO_PRODUCT_SEAT_30D_10', 'DODO_PRODUCT_MONTHLY_ADDON_10'],
          envOverride
        ),
        billingCycle: '30d',
        syncName: '30-Day +10 Extra Staff Seats',
      },
    ];
  }

  return [
    {
      count: 1,
      price: pricing.seatsMultiYear.pack1,
      dodoProductId: readPricingEnvRaw(
        ['DODO_PRODUCT_SEAT_MULTI_1', 'DODO_PRODUCT_LIFETIME_ADDON_1'],
        envOverride
      ),
      billingCycle: 'multi-year',
      syncName: 'Multi-Year +1 Extra Staff Seat',
    },
    {
      count: 5,
      price: pricing.seatsMultiYear.pack5,
      dodoProductId: readPricingEnvRaw(
        ['DODO_PRODUCT_SEAT_MULTI_5', 'DODO_PRODUCT_LIFETIME_ADDON_5'],
        envOverride
      ),
      billingCycle: 'multi-year',
      syncName: 'Multi-Year +5 Extra Staff Seats',
    },
    {
      count: 10,
      price: pricing.seatsMultiYear.pack10,
      dodoProductId: readPricingEnvRaw(
        ['DODO_PRODUCT_SEAT_MULTI_10', 'DODO_PRODUCT_LIFETIME_ADDON_10'],
        envOverride
      ),
      billingCycle: 'multi-year',
      syncName: 'Multi-Year +10 Extra Staff Seats',
    },
  ];
}

export function getAllExtraSeatPackConfigs(envOverride?: EnvRecord): ExtraSeatPackConfig[] {
  return [
    ...getPlanAwareExtraSeatPacks('30d', envOverride),
    ...getPlanAwareExtraSeatPacks('multi-year', envOverride),
  ];
}

export function resolvePlanSeatBillingCycle(plan: {
  id?: WorkspacePlanId;
  durationDays?: number;
  expiresAt?: Date | null;
}): ExtraSeatBillingCycle {
  if (plan.id === 'custom') return '30d';
  if (
    plan.id === 'starter' ||
    plan.id === 'team' ||
    plan.id === 'growth' ||
    plan.id === 'enterprise'
  ) {
    return 'multi-year';
  }
  if (typeof plan.durationDays === 'number' && plan.durationDays > 0 && plan.durationDays <= 90) {
    return '30d';
  }
  if (plan.expiresAt) {
    return '30d';
  }
  return 'multi-year';
}

export const MAX_EXTRA_SEATS = 500;

export interface ExtraSeatPackLineItem {
  packCount: ExtraSeatPackCount;
  quantity: number;
  unitPriceCents: number;
  dodoProductId: string;
}

export interface ExtraSeatsBreakdown {
  requestedSeats: number;
  grantedSeats: number;
  q10: number;
  q5: number;
  q1: number;
  totalCents: number;
  formattedTotal: string;
  exactBundleCostCents: number;
  singleSeatBaselineCents: number;
  savingsCents: number;
  autoUpgradeSavingsCents: number;
  formattedSavings: string;
  formattedAutoUpgradeSavings: string;
  autoUpgraded: boolean;
  bonusSeats: number;
  unitPriceCents: number;
  unitRateFormatted: string;
  pack5PriceFormatted: string;
  pack10PriceFormatted: string;
  billingCycle: ExtraSeatBillingCycle;
  packs: ExtraSeatPackLineItem[];
}

export function parseUsdCents(raw: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100);
}

export function formatUsdFromCents(cents: number, alwaysShowDecimals = true): string {
  const safe = Math.max(0, Math.round(cents));
  if (!alwaysShowDecimals && safe % 100 === 0) {
    return String(safe / 100);
  }
  return (safe / 100).toFixed(2);
}

export function formatCombinedPlanAndSeatsTotal(
  planPrice: string,
  extraSeatsCents: number
): string {
  const combinedCents = parseUsdCents(planPrice) + Math.max(0, Math.round(extraSeatsCents));
  return formatUsdFromCents(combinedCents, false);
}

interface PackDpEntry {
  cost: number;
  q10: number;
  q5: number;
  q1: number;
}

function isBetterPackCombo(candidate: PackDpEntry, current: PackDpEntry): boolean {
  if (candidate.cost !== current.cost) return candidate.cost < current.cost;
  const candItems = candidate.q10 + candidate.q5 + candidate.q1;
  const currItems = current.q10 + current.q5 + current.q1;
  if (candItems !== currItems) return candItems < currItems;
  if (candidate.q10 !== current.q10) return candidate.q10 > current.q10;
  return candidate.q5 > current.q5;
}

export function calculateExtraSeatsBreakdown(
  requestedSeatsRaw: number,
  cycle: ExtraSeatBillingCycle,
  envOverride?: EnvRecord
): ExtraSeatsBreakdown {
  const requestedSeats = Math.max(
    0,
    Math.min(MAX_EXTRA_SEATS, Math.floor(Number(requestedSeatsRaw) || 0))
  );
  const packConfigs = getPlanAwareExtraSeatPacks(cycle, envOverride);
  const p1Cfg = packConfigs.find((p) => p.count === 1)!;
  const p5Cfg = packConfigs.find((p) => p.count === 5)!;
  const p10Cfg = packConfigs.find((p) => p.count === 10)!;
  const legacyCfg = getServerExtraSeatsConfig(envOverride);

  const c1 = parseUsdCents(p1Cfg.price);
  const c5 = parseUsdCents(p5Cfg.price);
  const c10 = parseUsdCents(p10Cfg.price);

  const unitRateFormatted = formatUsdFromCents(c1, true);
  const pack5PriceFormatted = formatUsdFromCents(c5, true);
  const pack10PriceFormatted = formatUsdFromCents(c10, true);

  if (requestedSeats === 0) {
    return {
      requestedSeats: 0,
      grantedSeats: 0,
      q10: 0,
      q5: 0,
      q1: 0,
      totalCents: 0,
      formattedTotal: '0.00',
      exactBundleCostCents: 0,
      singleSeatBaselineCents: 0,
      savingsCents: 0,
      autoUpgradeSavingsCents: 0,
      formattedSavings: '0.00',
      formattedAutoUpgradeSavings: '0.00',
      autoUpgraded: false,
      bonusSeats: 0,
      unitPriceCents: c1,
      unitRateFormatted,
      pack5PriceFormatted,
      pack10PriceFormatted,
      billingCycle: cycle,
      packs: [],
    };
  }

  const maxSearch = Math.min(MAX_EXTRA_SEATS, requestedSeats + 9);
  const dp: PackDpEntry[] = new Array(maxSearch + 1);
  dp[0] = { cost: 0, q10: 0, q5: 0, q1: 0 };

  for (let s = 1; s <= maxSearch; s += 1) {
    let best: PackDpEntry = {
      cost: dp[s - 1].cost + c1,
      q10: dp[s - 1].q10,
      q5: dp[s - 1].q5,
      q1: dp[s - 1].q1 + 1,
    };
    if (s >= 5) {
      const cand5: PackDpEntry = {
        cost: dp[s - 5].cost + c5,
        q10: dp[s - 5].q10,
        q5: dp[s - 5].q5 + 1,
        q1: dp[s - 5].q1,
      };
      if (isBetterPackCombo(cand5, best)) best = cand5;
    }
    if (s >= 10) {
      const cand10: PackDpEntry = {
        cost: dp[s - 10].cost + c10,
        q10: dp[s - 10].q10 + 1,
        q5: dp[s - 10].q5,
        q1: dp[s - 10].q1,
      };
      if (isBetterPackCombo(cand10, best)) best = cand10;
    }
    dp[s] = best;
  }

  let bestSeats = requestedSeats;
  for (let s = requestedSeats + 1; s <= maxSearch; s += 1) {
    if (dp[s].cost < dp[bestSeats].cost) {
      bestSeats = s;
    }
  }

  const chosen = dp[bestSeats];
  const exactBundleCostCents = dp[requestedSeats].cost;
  const totalCents = chosen.cost;
  const singleSeatBaselineCents = requestedSeats * c1;
  const savingsCents = Math.max(0, singleSeatBaselineCents - totalCents);
  const autoUpgraded = bestSeats > requestedSeats;
  const autoUpgradeSavingsCents = autoUpgraded
    ? Math.max(0, exactBundleCostCents - totalCents)
    : 0;

  const packs: ExtraSeatPackLineItem[] = [];
  if (chosen.q10 > 0) {
    packs.push({
      packCount: 10,
      quantity: chosen.q10,
      unitPriceCents: c10,
      dodoProductId: p10Cfg.dodoProductId,
    });
  }
  if (chosen.q5 > 0) {
    packs.push({
      packCount: 5,
      quantity: chosen.q5,
      unitPriceCents: c5,
      dodoProductId: p5Cfg.dodoProductId || legacyCfg.dodoProductId,
    });
  }
  if (chosen.q1 > 0) {
    packs.push({
      packCount: 1,
      quantity: chosen.q1,
      unitPriceCents: c1,
      dodoProductId: p1Cfg.dodoProductId,
    });
  }

  return {
    requestedSeats,
    grantedSeats: bestSeats,
    q10: chosen.q10,
    q5: chosen.q5,
    q1: chosen.q1,
    totalCents,
    formattedTotal: formatUsdFromCents(totalCents, true),
    exactBundleCostCents,
    singleSeatBaselineCents,
    savingsCents,
    autoUpgradeSavingsCents,
    formattedSavings: formatUsdFromCents(savingsCents, true),
    formattedAutoUpgradeSavings: formatUsdFromCents(autoUpgradeSavingsCents, true),
    autoUpgraded,
    bonusSeats: bestSeats - requestedSeats,
    unitPriceCents: c1,
    unitRateFormatted,
    pack5PriceFormatted,
    pack10PriceFormatted,
    billingCycle: cycle,
    packs,
  };
}

export function normalizeLegacyOrTierPlan(rawPlan: unknown): WorkspacePlanId {
  if (typeof rawPlan !== 'string') return 'unactivated';
  const normalized = rawPlan.trim().toLowerCase();
  if (
    normalized === 'starter' ||
    normalized === 'team' ||
    normalized === 'growth' ||
    normalized === 'enterprise' ||
    normalized === 'custom'
  ) {
    return normalized;
  }
  if (normalized === 'pro') return 'team';
  if (normalized === 'free') return 'unactivated';
  return 'unactivated';
}

export function getPlanDisplayName(
  planId: WorkspacePlanId,
  envOverride?: EnvRecord
): string {
  if (planId === 'unactivated') return 'Free / Unactivated';
  const { plans } = getClientPlanCatalog(envOverride);
  const matched = plans.find((p) => p.id === planId);
  if (matched) return matched.name;
  return planId;
}

export function coerceDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'toDate' in value &&
    typeof (value as { toDate?: unknown }).toDate === 'function'
  ) {
    const d = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function computeWorkspaceBillingSummary(
  workspace: {
    plan?: unknown;
    licenseStatus?: unknown;
    baseSeats?: unknown;
    extraSeats?: unknown;
    licenseExpiresAt?: unknown;
    activatedAt?: unknown;
    lastPaymentId?: unknown;
    suspended?: unknown;
  } | null | undefined,
  activeStaffCount: number,
  pendingInvitesCount: number,
  now: Date = new Date(),
  envOverride?: EnvRecord
): WorkspaceBillingSummary {
  const planId = normalizeLegacyOrTierPlan(workspace?.plan);
  const planName = getPlanDisplayName(planId, envOverride);
  const expiresAt = coerceDateOrNull(workspace?.licenseExpiresAt);
  const activatedAt = coerceDateOrNull(workspace?.activatedAt);
  const lastPaymentId =
    typeof workspace?.lastPaymentId === 'string' && workspace.lastPaymentId.trim()
      ? workspace.lastPaymentId.trim()
      : null;

  let rawStatus: WorkspaceLicenseStatus = 'unactivated';
  if (workspace?.suspended === true || workspace?.licenseStatus === 'suspended') {
    rawStatus = 'suspended';
  } else if (workspace?.licenseStatus === 'refunded') {
    rawStatus = 'refunded';
  } else if (workspace?.licenseStatus === 'expired') {
    rawStatus = 'expired';
  } else if (workspace?.licenseStatus === 'active') {
    rawStatus = 'active';
  }

  let daysRemaining: number | null = null;
  if (expiresAt) {
    const diffMs = expiresAt.getTime() - now.getTime();
    daysRemaining =
      diffMs >= 0 ? Math.ceil(diffMs / 86_400_000) : Math.floor(diffMs / 86_400_000);
  }

  let effectiveStatus: WorkspaceLicenseStatus = rawStatus;
  if (rawStatus === 'active' && expiresAt && expiresAt.getTime() <= now.getTime()) {
    effectiveStatus = 'expired';
  }

  const isPlanActive = effectiveStatus === 'active' && planId !== 'unactivated';
  const isMultiYearPass =
    planId === 'starter' ||
    planId === 'team' ||
    planId === 'growth' ||
    planId === 'enterprise';
  const baseSeats = Math.max(0, Number(workspace?.baseSeats) || 0);
  const extraSeats = Math.max(0, Number(workspace?.extraSeats) || 0);
  const effectiveExtraSeats = isPlanActive ? extraSeats : 0;
  const totalAllowedStaff = isPlanActive ? baseSeats + effectiveExtraSeats : 0;
  const safeActiveStaff = Math.max(0, Math.floor(activeStaffCount));
  const safePendingInvites = Math.max(0, Math.floor(pendingInvitesCount));

  // Strictly Multi-Year Passes (1–2 Year tiers, never 30-Day Pass) within 14 days of activatedAt
  const refundDeadline =
    isPlanActive && isMultiYearPass && activatedAt
      ? new Date(activatedAt.getTime() + SELF_SERVE_REFUND_WINDOW_MS)
      : null;
  const refundEligible = Boolean(
    isPlanActive &&
      isMultiYearPass &&
      activatedAt &&
      lastPaymentId &&
      refundDeadline &&
      now.getTime() <= refundDeadline.getTime()
  );
  const refundDaysRemaining =
    refundEligible && refundDeadline
      ? Math.max(0, Math.ceil((refundDeadline.getTime() - now.getTime()) / 86_400_000))
      : null;

  return {
    planId,
    planName,
    rawStatus,
    effectiveStatus,
    isPlanActive,
    isMultiYearPass,
    expiresAt,
    daysRemaining,
    baseSeats,
    extraSeats,
    effectiveExtraSeats,
    totalAllowedStaff,
    activeStaffCount: safeActiveStaff,
    pendingInvitesCount: safePendingInvites,
    remainingInviteSlots: Math.max(0, totalAllowedStaff - safeActiveStaff - safePendingInvites),
    activatedAt,
    lastPaymentId,
    refundEligible,
    refundDeadline,
    refundDaysRemaining,
  };
}

export interface DowngradeSeatCheckResult {
  invitedMembersCount: number;
  planSeatsLimit: number;
  bundledExtraSeats: number;
  totalEffectiveSeats: number;
  rawPlanShortfall: number;
  shortfall: number;
  blocked: boolean;
  warningMessage: string | null;
}

/**
 * Evaluates whether a target pass (with optional bundled extra seats) covers all
 * currently active Company Staff + unexpired pending invites (excluding owner).
 */
export function evaluateDowngradeSeatRequirement(params: {
  activeStaffCount: number;
  pendingInvitesCount: number;
  planSeats: number;
  bundledExtraSeats?: number;
}): DowngradeSeatCheckResult {
  const safeActive = Math.max(0, Math.floor(Number(params.activeStaffCount) || 0));
  const safePending = Math.max(0, Math.floor(Number(params.pendingInvitesCount) || 0));
  const invitedMembersCount = safeActive + safePending;
  const planSeatsLimit = Math.max(0, Math.floor(Number(params.planSeats) || 0));
  const bundledExtraSeats = Math.max(0, Math.floor(Number(params.bundledExtraSeats) || 0));
  const totalEffectiveSeats = planSeatsLimit + bundledExtraSeats;
  const rawPlanShortfall = Math.max(0, invitedMembersCount - planSeatsLimit);
  const shortfall = Math.max(0, invitedMembersCount - totalEffectiveSeats);
  const blocked = shortfall > 0;

  return {
    invitedMembersCount,
    planSeatsLimit,
    bundledExtraSeats,
    totalEffectiveSeats,
    rawPlanShortfall,
    shortfall,
    blocked,
    warningMessage: blocked
      ? `You currently have ${invitedMembersCount} invited members, but your selected pass supports only ${totalEffectiveSeats} invites`
      : null,
  };
}
