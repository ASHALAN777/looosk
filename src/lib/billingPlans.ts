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
export const PASS_GRACE_PERIOD_DAYS = 5;
export const PASS_GRACE_PERIOD_MS = PASS_GRACE_PERIOD_DAYS * 86_400_000;

export type EntitlementKind = 'pass' | 'extra_seats' | 'admin_grant';
export type EntitlementBillingCategory = 'monthly' | 'multi_year';
export type EntitlementStatus =
  | 'active'
  | 'scheduled'
  | 'expired'
  | 'refunded'
  | 'overridden'
  | 'cancelled';

export interface RawEntitlementInput {
  id?: string;
  entitlementId?: string;
  paymentId?: unknown;
  kind?: unknown;
  planKey?: unknown;
  planName?: unknown;
  billingCategory?: unknown;
  billingCycle?: unknown;
  seats?: unknown;
  baseSeats?: unknown;
  extraSeats?: unknown;
  durationDays?: unknown;
  startsAt?: unknown;
  expiresAt?: unknown;
  graceEndsAt?: unknown;
  status?: unknown;
  linkedPassEntitlementId?: unknown;
  overriddenAt?: unknown;
  overriddenByEntitlementId?: unknown;
  refundSuperseded?: unknown;
  refundSupersededAt?: unknown;
  refundedAt?: unknown;
  refundId?: unknown;
  amountCents?: unknown;
  grantedByEmail?: unknown;
  reason?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface NormalizedEntitlement {
  id: string;
  entitlementId: string;
  paymentId: string;
  kind: EntitlementKind;
  planKey: WorkspacePlanId;
  planName: string;
  billingCategory: EntitlementBillingCategory;
  seats: number;
  durationDays: number;
  startsAt: Date;
  expiresAt: Date | null;
  graceEndsAt: Date | null;
  status: EntitlementStatus;
  linkedPassEntitlementId: string | null;
  overriddenAt: Date | null;
  overriddenByEntitlementId: string | null;
  refundSuperseded: boolean;
  refundSupersededAt: Date | null;
  refundedAt: Date | null;
  refundId: string | null;
  amountCents: number;
  grantedByEmail: string | null;
  reason: string | null;
  createdAt: Date;
}

export interface QueuedPassSummary {
  entitlementId: string;
  paymentId: string;
  kind: 'pass' | 'admin_grant';
  planKey: WorkspacePlanId;
  planName: string;
  billingCategory: EntitlementBillingCategory;
  baseSeats: number;
  extraSeats: number;
  totalSeats: number;
  durationDays: number;
  startsAt: Date;
  expiresAt: Date | null;
  graceEndsAt: Date | null;
  status: EntitlementStatus;
  createdAt: Date;
  inGracePeriod: boolean;
  graceDaysRemaining: number | null;
  refundSuperseded: boolean;
  refundEligible: boolean;
  refundDeadline: Date | null;
  refundDaysRemaining: number | null;
  refundBlockedReason: string | null;
}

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
  inGracePeriod: boolean;
  graceEndsAt: Date | null;
  graceDaysRemaining: number | null;
  expiresAt: Date | null;
  daysRemaining: number | null;
  baseSeats: number;
  extraSeats: number;
  effectiveExtraSeats: number;
  totalAllowedStaff: number;
  activeStaffCount: number;
  pendingInvitesCount: number;
  remainingInviteSlots: number;
  excessSeatsCount: number;
  activatedAt: Date | null;
  lastPaymentId: string | null;
  activeEntitlementId: string | null;
  activeBillingCategory: EntitlementBillingCategory | null;
  availableExtraSeatCategories: EntitlementBillingCategory[];
  hasQueuedPasses: boolean;
  activePass: QueuedPassSummary | null;
  scheduledQueue: QueuedPassSummary[];
  allEntitlements: NormalizedEntitlement[];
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
  if (val === 'multi-year' || val === 'multi_year' || val === 'lifetime') return 'multi-year';
  return undefined;
}

export function normalizeEntitlementBillingCategory(
  raw: unknown
): EntitlementBillingCategory | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim().toLowerCase();
  if (val === '30d' || val === 'monthly') return 'monthly';
  if (val === 'multi-year' || val === 'multi_year' || val === 'lifetime') return 'multi_year';
  return undefined;
}

export function seatCycleToBillingCategory(
  cycle: ExtraSeatBillingCycle
): EntitlementBillingCategory {
  return cycle === '30d' ? 'monthly' : 'multi_year';
}

export function billingCategoryToSeatCycle(
  category: EntitlementBillingCategory
): ExtraSeatBillingCycle {
  return category === 'monthly' ? '30d' : 'multi-year';
}

export function resolveEntitlementBillingCategory(input: {
  billingCategory?: unknown;
  billingCycle?: unknown;
  kind?: unknown;
  planKey?: unknown;
  durationDays?: unknown;
  expiresAt?: unknown;
}): EntitlementBillingCategory {
  const dur = Number(input.durationDays);
  const rawKind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  // Explicit giveaway duration (+30d = monthly, +365d/+730d = multi_year) overrides inherited planKey
  if (rawKind === 'admin_grant' && Number.isFinite(dur) && dur > 0) {
    return dur <= 90 ? 'monthly' : 'multi_year';
  }
  const explicitCat = normalizeEntitlementBillingCategory(
    input.billingCategory ?? input.billingCycle
  );
  if (explicitCat) return explicitCat;
  const planId = normalizeLegacyOrTierPlan(input.planKey);
  if (planId === 'custom') return 'monthly';
  if (
    planId === 'starter' ||
    planId === 'team' ||
    planId === 'growth' ||
    planId === 'enterprise'
  ) {
    return 'multi_year';
  }
  if (Number.isFinite(dur) && dur > 0 && dur <= 90) {
    return 'monthly';
  }
  if (input.expiresAt) return 'monthly';
  return 'multi_year';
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

export function normalizeEntitlementRecord(
  raw: RawEntitlementInput,
  envOverride?: EnvRecord
): NormalizedEntitlement | null {
  if (!raw || typeof raw !== 'object') return null;
  const entitlementId = String(raw.entitlementId || raw.id || '').trim();
  if (!entitlementId) return null;

  const rawKind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : 'pass';
  const kind: EntitlementKind =
    rawKind === 'extra_seats' || rawKind === 'admin_grant' ? rawKind : 'pass';

  const planKey = normalizeLegacyOrTierPlan(raw.planKey);
  const createdAt = coerceDateOrNull(raw.createdAt) || coerceDateOrNull(raw.startsAt) || new Date(0);
  const startsAt = coerceDateOrNull(raw.startsAt) || createdAt;
  const durationDays = Math.max(0, Math.floor(Number(raw.durationDays) || 0));
  const rawExpiresAt = coerceDateOrNull(raw.expiresAt);
  const expiresAt =
    rawExpiresAt ??
    (durationDays > 0 ? new Date(startsAt.getTime() + durationDays * 86_400_000) : null);
  const rawGraceEndsAt = coerceDateOrNull(raw.graceEndsAt);
  const graceEndsAt =
    rawGraceEndsAt ?? (expiresAt ? new Date(expiresAt.getTime() + PASS_GRACE_PERIOD_MS) : null);

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'scheduled';
  const status: EntitlementStatus =
    rawStatus === 'active' ||
    rawStatus === 'scheduled' ||
    rawStatus === 'expired' ||
    rawStatus === 'refunded' ||
    rawStatus === 'overridden' ||
    rawStatus === 'cancelled'
      ? rawStatus
      : 'scheduled';

  const billingCategory = resolveEntitlementBillingCategory({
    billingCategory: raw.billingCategory,
    billingCycle: raw.billingCycle,
    kind,
    planKey,
    durationDays,
    expiresAt,
  });

  const seatsRaw =
    raw.seats !== undefined
      ? raw.seats
      : kind === 'extra_seats'
        ? raw.extraSeats
        : raw.baseSeats;
  const seats = Math.max(0, Math.floor(Number(seatsRaw) || 0));

  const planName =
    typeof raw.planName === 'string' && raw.planName.trim()
      ? raw.planName.trim()
      : kind === 'extra_seats'
        ? `${billingCategory === 'monthly' ? '30-Day' : 'Multi-Year'} +${seats} Extra Seat${seats === 1 ? '' : 's'}`
        : getPlanDisplayName(planKey, envOverride);

  return {
    id: String(raw.id || entitlementId),
    entitlementId,
    paymentId: typeof raw.paymentId === 'string' ? raw.paymentId.trim() : '',
    kind,
    planKey,
    planName,
    billingCategory,
    seats,
    durationDays,
    startsAt,
    expiresAt,
    graceEndsAt,
    status,
    linkedPassEntitlementId:
      typeof raw.linkedPassEntitlementId === 'string' && raw.linkedPassEntitlementId.trim()
        ? raw.linkedPassEntitlementId.trim()
        : null,
    overriddenAt: coerceDateOrNull(raw.overriddenAt),
    overriddenByEntitlementId:
      typeof raw.overriddenByEntitlementId === 'string' && raw.overriddenByEntitlementId.trim()
        ? raw.overriddenByEntitlementId.trim()
        : null,
    refundSuperseded: raw.refundSuperseded === true,
    refundSupersededAt: coerceDateOrNull(raw.refundSupersededAt),
    refundedAt: coerceDateOrNull(raw.refundedAt),
    refundId:
      typeof raw.refundId === 'string' && raw.refundId.trim() ? raw.refundId.trim() : null,
    amountCents: Math.max(0, Math.round(Number(raw.amountCents) || 0)),
    grantedByEmail:
      typeof raw.grantedByEmail === 'string' && raw.grantedByEmail.trim()
        ? raw.grantedByEmail.trim()
        : null,
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : null,
    createdAt,
  };
}

export interface RecalculatedEntitlementState {
  entitlements: NormalizedEntitlement[];
  activePass: QueuedPassSummary | null;
  scheduledQueue: QueuedPassSummary[];
  effectiveStatus: WorkspaceLicenseStatus;
  isPlanActive: boolean;
  inGracePeriod: boolean;
  graceEndsAt: Date | null;
  graceDaysRemaining: number | null;
  planId: WorkspacePlanId;
  planName: string;
  baseSeats: number;
  extraSeats: number;
  expiresAt: Date | null;
  daysRemaining: number | null;
  activatedAt: Date | null;
  lastPaymentId: string | null;
  activeEntitlementId: string | null;
  activeBillingCategory: EntitlementBillingCategory | null;
  availableExtraSeatCategories: EntitlementBillingCategory[];
}

function buildPassRefundFields(
  pass: NormalizedEntitlement,
  now: Date,
  isTopOfQueue = true
): {
  refundEligible: boolean;
  refundDeadline: Date | null;
  refundDaysRemaining: number | null;
  refundBlockedReason: string | null;
} {
  const isRefundableStatus = pass.status === 'active' || pass.status === 'scheduled';
  const isPaidPass = pass.kind === 'pass';
  const isMultiYear = pass.billingCategory === 'multi_year';
  const hasPaymentId = Boolean(pass.paymentId && !pass.paymentId.startsWith('legacy_'));
  if (!isRefundableStatus || !isPaidPass || !isMultiYear || !hasPaymentId) {
    return {
      refundEligible: false,
      refundDeadline: null,
      refundDaysRemaining: null,
      refundBlockedReason: null,
    };
  }
  const purchaseAnchor = pass.createdAt.getTime() > 0 ? pass.createdAt : pass.startsAt;
  const refundDeadline = new Date(purchaseAnchor.getTime() + SELF_SERVE_REFUND_WINDOW_MS);
  const withinWindow = now.getTime() <= refundDeadline.getTime();
  if (pass.refundSuperseded) {
    return {
      refundEligible: false,
      refundDeadline,
      refundDaysRemaining: null,
      refundBlockedReason: 'Refund unavailable — superseded by newer pass',
    };
  }
  if (!withinWindow) {
    return {
      refundEligible: false,
      refundDeadline,
      refundDaysRemaining: null,
      refundBlockedReason: null,
    };
  }
  if (!isTopOfQueue) {
    return {
      refundEligible: false,
      refundDeadline,
      refundDaysRemaining: null,
      refundBlockedReason: 'Refund unavailable while newer pass is queued',
    };
  }
  const refundDaysRemaining = Math.max(
    0,
    Math.ceil((refundDeadline.getTime() - now.getTime()) / 86_400_000)
  );
  return {
    refundEligible: true,
    refundDeadline,
    refundDaysRemaining,
    refundBlockedReason: null,
  };
}

export function recalculateEntitlementsPure(
  rawList: RawEntitlementInput[],
  now: Date = new Date(),
  envOverride?: EnvRecord
): RecalculatedEntitlementState {
  const nowMs = now.getTime();
  const cloned: NormalizedEntitlement[] = [];
  for (const item of rawList || []) {
    const norm = normalizeEntitlementRecord(item, envOverride);
    if (norm) {
      cloned.push({
        ...norm,
        startsAt: new Date(norm.startsAt.getTime()),
        expiresAt: norm.expiresAt ? new Date(norm.expiresAt.getTime()) : null,
        graceEndsAt: norm.graceEndsAt ? new Date(norm.graceEndsAt.getTime()) : null,
        overriddenAt: norm.overriddenAt ? new Date(norm.overriddenAt.getTime()) : null,
        refundSupersededAt: norm.refundSupersededAt
          ? new Date(norm.refundSupersededAt.getTime())
          : null,
        refundedAt: norm.refundedAt ? new Date(norm.refundedAt.getTime()) : null,
        createdAt: new Date(norm.createdAt.getTime()),
      });
    }
  }

  const passLike = cloned.filter((e) => e.kind === 'pass' || e.kind === 'admin_grant');
  const seatRecords = cloned.filter((e) => e.kind === 'extra_seats');

  // Preserve refunded, overridden, and permanently expired historical passes as terminal
  const livePasses = passLike
    .filter((e) => e.status === 'active' || e.status === 'scheduled')
    .sort((a, b) => {
      // Currently active pass goes first unless already expired and superseded
      const sa = a.startsAt.getTime() - b.startsAt.getTime();
      if (sa !== 0) return sa;
      const ca = a.createdAt.getTime() - b.createdAt.getTime();
      if (ca !== 0) return ca;
      return a.entitlementId.localeCompare(b.entitlementId);
    });

  let activePassEnt: NormalizedEntitlement | null = null;
  const remainingQueue: NormalizedEntitlement[] = [];

  // Determine the single active pass and contiguously stitch scheduled passes behind it
  for (let i = 0; i < livePasses.length; i += 1) {
    const candidate = livePasses[i];
    const hasSuccessor = i + 1 < livePasses.length;

    if (!activePassEnt) {
      // If candidate was scheduled in the future because an earlier active pass was removed/refunded, promote it now
      if (candidate.status === 'scheduled' && candidate.startsAt.getTime() > nowMs) {
        candidate.startsAt = new Date(nowMs);
        candidate.expiresAt =
          candidate.durationDays > 0
            ? new Date(nowMs + candidate.durationDays * 86_400_000)
            : candidate.expiresAt && candidate.expiresAt.getTime() > nowMs
              ? candidate.expiresAt
              : null;
        candidate.graceEndsAt = candidate.expiresAt
          ? new Date(candidate.expiresAt.getTime() + PASS_GRACE_PERIOD_MS)
          : null;
      }

      if (candidate.expiresAt) {
        const expMs = candidate.expiresAt.getTime();
        const graceMs = (
          candidate.graceEndsAt ?? new Date(expMs + PASS_GRACE_PERIOD_MS)
        ).getTime();
        candidate.graceEndsAt = new Date(graceMs);

        if (expMs <= nowMs) {
          if (hasSuccessor || nowMs >= graceMs) {
            candidate.status = 'expired';
            continue;
          }
          // Within 5-day grace window with no queued successor -> remains active
          candidate.status = 'active';
          activePassEnt = candidate;
          continue;
        }
      }

      candidate.status = 'active';
      activePassEnt = candidate;
    } else {
      remainingQueue.push(candidate);
    }
  }

  // Stitch scheduled queue contiguously right after activePassEnt without leaving gaps
  let cursorMs: number | null = activePassEnt?.expiresAt
    ? activePassEnt.expiresAt.getTime()
    : null;

  for (const queued of remainingQueue) {
    if (cursorMs !== null) {
      const targetStartMs = Math.max(nowMs, cursorMs);
      if (queued.startsAt.getTime() !== targetStartMs) {
        queued.startsAt = new Date(targetStartMs);
        if (queued.durationDays > 0) {
          queued.expiresAt = new Date(targetStartMs + queued.durationDays * 86_400_000);
        } else if (queued.expiresAt) {
          const spanMs = Math.max(0, queued.expiresAt.getTime() - queued.startsAt.getTime());
          queued.expiresAt = spanMs > 0 ? new Date(targetStartMs + spanMs) : null;
        }
        queued.graceEndsAt = queued.expiresAt
          ? new Date(queued.expiresAt.getTime() + PASS_GRACE_PERIOD_MS)
          : null;
      }
      cursorMs = queued.expiresAt ? queued.expiresAt.getTime() : null;
    }
    queued.status = 'scheduled';
  }

  const passById = new Map<string, NormalizedEntitlement>();
  for (const p of passLike) {
    passById.set(p.entitlementId, p);
  }

  const liveQueueOrder = [
    ...(activePassEnt ? [activePassEnt] : []),
    ...remainingQueue,
  ];

  interface CategorySeatPool {
    anchorPass: NormalizedEntitlement;
    startsAt: Date;
    expiresAt: Date | null;
    graceEndsAt: Date | null;
    status: 'active' | 'scheduled';
  }

  const categoryPools = new Map<EntitlementBillingCategory, CategorySeatPool>();
  for (const category of ['monthly', 'multi_year'] as const) {
    const categoryPasses = liveQueueOrder.filter((p) => p.billingCategory === category);
    if (categoryPasses.length === 0) continue;
    const anchorPass = categoryPasses[0];
    const tailPass = categoryPasses[categoryPasses.length - 1];
    const poolExpiresAt = categoryPasses.some((p) => p.expiresAt === null)
      ? null
      : tailPass.expiresAt
        ? new Date(tailPass.expiresAt.getTime())
        : null;
    const poolGraceEndsAt = poolExpiresAt
      ? new Date(poolExpiresAt.getTime() + PASS_GRACE_PERIOD_MS)
      : null;
    const poolStatus: 'active' | 'scheduled' =
      activePassEnt && activePassEnt.billingCategory === category ? 'active' : 'scheduled';
    categoryPools.set(category, {
      anchorPass,
      startsAt: new Date(anchorPass.startsAt.getTime()),
      expiresAt: poolExpiresAt,
      graceEndsAt: poolGraceEndsAt,
      status: poolStatus,
    });
  }

  const livePassIds = new Set(liveQueueOrder.map((p) => p.entitlementId));

  // Reconcile category-pooled extra_seats entitlements against live passes in the SAME billingCategory:
  // - Extra seats are strictly non-refundable and NEVER closed by individual pass refunds or overrides
  // - Monthly extra seats pool across all remaining live Monthly passes; expire only when zero Monthly passes remain
  // - Multi-Year extra seats pool across all remaining live Multi-Year passes; expire only when zero Multi-Year passes remain
  for (const seat of seatRecords) {
    if (
      seat.status === 'refunded' ||
      seat.status === 'overridden' ||
      seat.status === 'cancelled'
    ) {
      continue;
    }

    const linked = seat.linkedPassEntitlementId
      ? passById.get(seat.linkedPassEntitlementId) ?? null
      : null;

    const pool = categoryPools.get(seat.billingCategory) ?? null;
    if (pool) {
      if (!seat.linkedPassEntitlementId || !livePassIds.has(seat.linkedPassEntitlementId)) {
        seat.linkedPassEntitlementId = pool.anchorPass.entitlementId;
      }
      seat.startsAt = new Date(pool.startsAt.getTime());
      seat.expiresAt = pool.expiresAt ? new Date(pool.expiresAt.getTime()) : null;
      seat.graceEndsAt = pool.graceEndsAt ? new Date(pool.graceEndsAt.getTime()) : null;
      seat.status = pool.status;
    } else {
      seat.status = 'expired';
      if (!linked || linked.status !== 'expired') {
        seat.linkedPassEntitlementId = null;
      }
    }
  }

  // Pooled extra seat totals strictly scoped per billingCategory
  const extraSeatsByCategory = new Map<EntitlementBillingCategory, number>();
  for (const s of seatRecords) {
    if (s.status !== 'active' && s.status !== 'scheduled') continue;
    extraSeatsByCategory.set(
      s.billingCategory,
      (extraSeatsByCategory.get(s.billingCategory) ?? 0) + s.seats
    );
  }
  const extraSeatsForPass = (pass: NormalizedEntitlement): number =>
    extraSeatsByCategory.get(pass.billingCategory) ?? 0;

  const topQueuePassId =
    liveQueueOrder.length > 0 ? liveQueueOrder[liveQueueOrder.length - 1].entitlementId : null;

  const toPassSummary = (pass: NormalizedEntitlement): QueuedPassSummary => {
    const expMs = pass.expiresAt ? pass.expiresAt.getTime() : null;
    const graceMs = pass.graceEndsAt
      ? pass.graceEndsAt.getTime()
      : expMs !== null
        ? expMs + PASS_GRACE_PERIOD_MS
        : null;
    const inGrace = Boolean(
      pass.status === 'active' &&
        expMs !== null &&
        expMs <= nowMs &&
        graceMs !== null &&
        nowMs < graceMs
    );
    const graceDaysRemaining =
      inGrace && graceMs !== null
        ? Math.max(1, Math.ceil((graceMs - nowMs) / 86_400_000))
        : null;
    const extraForThisPass =
      pass.status === 'active' || pass.status === 'scheduled' ? extraSeatsForPass(pass) : 0;
    const refundInfo = buildPassRefundFields(
      pass,
      now,
      topQueuePassId === null || pass.entitlementId === topQueuePassId
    );
    return {
      entitlementId: pass.entitlementId,
      paymentId: pass.paymentId,
      kind: pass.kind === 'admin_grant' ? 'admin_grant' : 'pass',
      planKey: pass.planKey,
      planName: pass.planName,
      billingCategory: pass.billingCategory,
      baseSeats: pass.seats,
      extraSeats: extraForThisPass,
      totalSeats: pass.seats + extraForThisPass,
      durationDays: pass.durationDays,
      startsAt: pass.startsAt,
      expiresAt: pass.expiresAt,
      graceEndsAt: pass.graceEndsAt,
      status: pass.status,
      createdAt: pass.createdAt,
      inGracePeriod: inGrace,
      graceDaysRemaining,
      refundSuperseded: pass.refundSuperseded,
      ...refundInfo,
    };
  };

  const activePass = activePassEnt ? toPassSummary(activePassEnt) : null;
  const scheduledQueue = remainingQueue.map(toPassSummary);

  const categorySet = new Set<EntitlementBillingCategory>();
  if (activePass) categorySet.add(activePass.billingCategory);
  for (const q of scheduledQueue) categorySet.add(q.billingCategory);

  let effectiveStatus: WorkspaceLicenseStatus = 'unactivated';
  if (activePass) {
    effectiveStatus = 'active';
  } else if (passLike.length > 0) {
    const latestTerminal = [...passLike].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
    )[0];
    if (latestTerminal?.status === 'refunded') effectiveStatus = 'refunded';
    else if (
      latestTerminal?.status === 'expired' ||
      latestTerminal?.status === 'overridden' ||
      latestTerminal?.status === 'cancelled'
    ) {
      effectiveStatus = 'expired';
    }
  }

  let daysRemaining: number | null = null;
  if (activePass?.expiresAt) {
    const diffMs = activePass.expiresAt.getTime() - nowMs;
    daysRemaining =
      diffMs >= 0 ? Math.ceil(diffMs / 86_400_000) : Math.floor(diffMs / 86_400_000);
  }

  return {
    entitlements: cloned,
    activePass,
    scheduledQueue,
    effectiveStatus,
    isPlanActive: Boolean(activePass && activePass.planKey !== 'unactivated'),
    inGracePeriod: Boolean(activePass?.inGracePeriod),
    graceEndsAt: activePass?.graceEndsAt ?? null,
    graceDaysRemaining: activePass?.graceDaysRemaining ?? null,
    planId: activePass ? activePass.planKey : 'unactivated',
    planName: activePass
      ? activePass.planName
      : getPlanDisplayName('unactivated', envOverride),
    baseSeats: activePass ? activePass.baseSeats : 0,
    extraSeats: activePass ? activePass.extraSeats : 0,
    expiresAt: activePass?.expiresAt ?? null,
    daysRemaining,
    activatedAt: activePass?.startsAt ?? null,
    lastPaymentId: activePass?.paymentId || null,
    activeEntitlementId: activePass?.entitlementId ?? null,
    activeBillingCategory: activePass?.billingCategory ?? null,
    availableExtraSeatCategories: Array.from(categorySet),
  };
}

export function computeWorkspaceBillingSummary(
  workspace: {
    plan?: unknown;
    licenseStatus?: unknown;
    baseSeats?: unknown;
    extraSeats?: unknown;
    licenseExpiresAt?: unknown;
    licenseGraceEndsAt?: unknown;
    activeEntitlementId?: unknown;
    activatedAt?: unknown;
    lastPaymentId?: unknown;
    suspended?: unknown;
  } | null | undefined,
  activeStaffCount: number,
  pendingInvitesCount: number,
  now: Date = new Date(),
  envOverride?: EnvRecord,
  entitlements?: RawEntitlementInput[]
): WorkspaceBillingSummary {
  const safeActiveStaff = Math.max(0, Math.floor(activeStaffCount));
  const safePendingInvites = Math.max(0, Math.floor(pendingInvitesCount));

  if (Array.isArray(entitlements) && entitlements.length > 0) {
    const engine = recalculateEntitlementsPure(entitlements, now, envOverride);
    const suspended = workspace?.suspended === true || workspace?.licenseStatus === 'suspended';
    const effectiveStatus: WorkspaceLicenseStatus = suspended
      ? 'suspended'
      : engine.effectiveStatus;
    const isPlanActive = !suspended && engine.isPlanActive;
    const activePass = engine.activePass;
    const isMultiYearPass = activePass ? activePass.billingCategory === 'multi_year' : false;
    const baseSeats = isPlanActive ? engine.baseSeats : 0;
    const effectiveExtraSeats = isPlanActive ? engine.extraSeats : 0;
    const totalAllowedStaff = isPlanActive ? baseSeats + effectiveExtraSeats : 0;

    return {
      planId: isPlanActive ? engine.planId : 'unactivated',
      planName: isPlanActive
        ? engine.planName
        : getPlanDisplayName(normalizeLegacyOrTierPlan(workspace?.plan), envOverride),
      rawStatus:
        workspace?.licenseStatus === 'active' ||
        workspace?.licenseStatus === 'expired' ||
        workspace?.licenseStatus === 'suspended' ||
        workspace?.licenseStatus === 'refunded'
          ? workspace.licenseStatus
          : effectiveStatus,
      effectiveStatus,
      isPlanActive,
      isMultiYearPass,
      inGracePeriod: isPlanActive ? engine.inGracePeriod : false,
      graceEndsAt: isPlanActive ? engine.graceEndsAt : null,
      graceDaysRemaining: isPlanActive ? engine.graceDaysRemaining : null,
      expiresAt: engine.expiresAt,
      daysRemaining: engine.daysRemaining,
      baseSeats,
      extraSeats: engine.extraSeats,
      effectiveExtraSeats,
      totalAllowedStaff,
      activeStaffCount: safeActiveStaff,
      pendingInvitesCount: safePendingInvites,
      remainingInviteSlots: Math.max(0, totalAllowedStaff - safeActiveStaff - safePendingInvites),
      excessSeatsCount: isPlanActive ? Math.max(0, safeActiveStaff - totalAllowedStaff) : 0,
      activatedAt: engine.activatedAt,
      lastPaymentId: engine.lastPaymentId,
      activeEntitlementId: engine.activeEntitlementId,
      activeBillingCategory: engine.activeBillingCategory,
      availableExtraSeatCategories: engine.availableExtraSeatCategories,
      hasQueuedPasses: engine.scheduledQueue.length > 0,
      activePass,
      scheduledQueue: engine.scheduledQueue,
      allEntitlements: engine.entitlements,
      refundEligible: Boolean(isPlanActive && activePass?.refundEligible),
      refundDeadline: activePass?.refundDeadline ?? null,
      refundDaysRemaining: activePass?.refundDaysRemaining ?? null,
    };
  }

  const planId = normalizeLegacyOrTierPlan(workspace?.plan);
  const planName = getPlanDisplayName(planId, envOverride);
  const expiresAt = coerceDateOrNull(workspace?.licenseExpiresAt);
  const graceEndsAt =
    coerceDateOrNull(workspace?.licenseGraceEndsAt) ??
    (expiresAt ? new Date(expiresAt.getTime() + PASS_GRACE_PERIOD_MS) : null);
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

  let inGracePeriod = false;
  let graceDaysRemaining: number | null = null;
  let effectiveStatus: WorkspaceLicenseStatus = rawStatus;

  if (rawStatus === 'active' && expiresAt && expiresAt.getTime() <= now.getTime()) {
    if (graceEndsAt && now.getTime() < graceEndsAt.getTime()) {
      inGracePeriod = true;
      graceDaysRemaining = Math.max(
        1,
        Math.ceil((graceEndsAt.getTime() - now.getTime()) / 86_400_000)
      );
      effectiveStatus = 'active';
    } else {
      effectiveStatus = 'expired';
    }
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
  const activeCategory: EntitlementBillingCategory | null =
    planId === 'unactivated' ? null : isMultiYearPass ? 'multi_year' : 'monthly';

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

  const syntheticActivePass: QueuedPassSummary | null =
    isPlanActive
      ? {
          entitlementId:
            typeof workspace?.activeEntitlementId === 'string' && workspace.activeEntitlementId.trim()
              ? workspace.activeEntitlementId.trim()
              : 'legacy_active',
          paymentId: lastPaymentId || '',
          kind: 'pass',
          planKey: planId,
          planName,
          billingCategory: activeCategory || 'multi_year',
          baseSeats,
          extraSeats: effectiveExtraSeats,
          totalSeats: baseSeats + effectiveExtraSeats,
          durationDays: isMultiYearPass ? (planId === 'starter' ? 365 : 730) : 30,
          startsAt: activatedAt || now,
          expiresAt,
          graceEndsAt,
          status: 'active',
          createdAt: activatedAt || now,
          inGracePeriod,
          graceDaysRemaining,
          refundEligible,
          refundSuperseded: false,
          refundDeadline,
          refundDaysRemaining,
          refundBlockedReason: null,
        }
      : null;

  return {
    planId,
    planName,
    rawStatus,
    effectiveStatus,
    isPlanActive,
    isMultiYearPass,
    inGracePeriod,
    graceEndsAt: isPlanActive ? graceEndsAt : null,
    graceDaysRemaining,
    expiresAt,
    daysRemaining,
    baseSeats,
    extraSeats,
    effectiveExtraSeats,
    totalAllowedStaff,
    activeStaffCount: safeActiveStaff,
    pendingInvitesCount: safePendingInvites,
    remainingInviteSlots: Math.max(0, totalAllowedStaff - safeActiveStaff - safePendingInvites),
    excessSeatsCount: isPlanActive ? Math.max(0, safeActiveStaff - totalAllowedStaff) : 0,
    activatedAt,
    lastPaymentId,
    activeEntitlementId: syntheticActivePass?.entitlementId ?? null,
    activeBillingCategory: activeCategory,
    availableExtraSeatCategories: activeCategory ? [activeCategory] : [],
    hasQueuedPasses: false,
    activePass: syntheticActivePass,
    scheduledQueue: [],
    allEntitlements: [],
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

export interface ClientAiCreditPack {
  id: 'ai_5' | 'ai_10' | 'ai_15';
  name: string;
  requests: number;
  bonusRequests: number;
  priceUsd: string;
}

function readAiPackPriceEnv(key: 'VITE_PRICE_AI_5' | 'VITE_PRICE_AI_10' | 'VITE_PRICE_AI_15', fallback: string, envOverride?: EnvRecord): string {
  const raw = readPricingEnvRaw([key], envOverride);
  const parsed = Number(raw);
  return raw && Number.isFinite(parsed) && parsed > 0 ? raw : fallback;
}

/**
 * Client-safe AI request pack catalog driven strictly by VITE_PRICE_AI_5/10/15.
 * Uses base request counts only (100, 250, 400) and never alters pass or seat pricing.
 */
export function getClientAiCreditPacks(envOverride?: EnvRecord): ClientAiCreditPack[] {
  return [
    {
      id: 'ai_5',
      name: 'AI Starter Pack',
      requests: 100,
      bonusRequests: 0,
      priceUsd: readAiPackPriceEnv('VITE_PRICE_AI_5', '5', envOverride),
    },
    {
      id: 'ai_10',
      name: 'AI Growth Pack',
      requests: 250,
      bonusRequests: 0,
      priceUsd: readAiPackPriceEnv('VITE_PRICE_AI_10', '10', envOverride),
    },
    {
      id: 'ai_15',
      name: 'AI Pro Pack',
      requests: 400,
      bonusRequests: 0,
      priceUsd: readAiPackPriceEnv('VITE_PRICE_AI_15', '15', envOverride),
    },
  ];
}

