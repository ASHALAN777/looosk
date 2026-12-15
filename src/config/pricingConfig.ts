export type EnvRecord = Record<string, string | undefined>;

export interface DynamicPricingDefaults {
  plans: {
    custom30d: string;
    starter1y: string;
    team2y: string;
    growing3y: string;
    enterprise4y: string;
  };
  seats30d: {
    pack1: string;
    pack5: string;
    pack10: string;
  };
  seatsMultiYear: {
    pack1: string;
    pack5: string;
    pack10: string;
  };
}

export const PRICING_DEFAULTS: DynamicPricingDefaults = {
  plans: {
    custom30d: '9',
    starter1y: '39',
    team2y: '79',
    growing3y: '149',
    enterprise4y: '499',
  },
  seats30d: {
    pack1: '1.00',
    pack5: '3.50',
    pack10: '6.00',
  },
  seatsMultiYear: {
    pack1: '3.99',
    pack5: '14.99',
    pack10: '26.99',
  },
};

export function readPricingEnvRaw(keys: string[], envOverride?: EnvRecord): string {
  const viteEnv =
    typeof import.meta !== 'undefined'
      ? (import.meta as unknown as { env?: EnvRecord }).env
      : undefined;

  for (const key of keys) {
    if (envOverride && typeof envOverride[key] === 'string') {
      const trimmed = envOverride[key]!.trim();
      if (trimmed !== '') return trimmed;
    }
    if (viteEnv && typeof viteEnv[key] === 'string') {
      const trimmed = viteEnv[key]!.trim();
      if (trimmed !== '') return trimmed;
    }
    if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string') {
      const trimmed = process.env[key]!.trim();
      if (trimmed !== '') return trimmed;
    }
  }
  return '';
}

export function readPriceEnv(
  keys: string[],
  fallback: string,
  envOverride?: EnvRecord
): string {
  const raw = readPricingEnvRaw(keys, envOverride);
  if (!raw) return fallback;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return raw;
}

export function readPositiveIntEnv(
  keys: string[],
  fallback: number,
  envOverride?: EnvRecord
): number {
  const raw = readPricingEnvRaw(keys, envOverride);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export interface DynamicPricingSnapshot {
  plans: {
    custom30d: string;
    starter1y: string;
    team2y: string;
    growing3y: string;
    enterprise4y: string;
  };
  seats30d: {
    pack1: string;
    pack5: string;
    pack10: string;
  };
  seatsMultiYear: {
    pack1: string;
    pack5: string;
    pack10: string;
  };
}

export function getDynamicPricing(envOverride?: EnvRecord): DynamicPricingSnapshot {
  return {
    plans: {
      custom30d: readPriceEnv(
        ['VITE_PRICE_30_DAY', 'PRICE_30_DAY', 'VITE_PLAN_CUSTOM_PRICE'],
        PRICING_DEFAULTS.plans.custom30d,
        envOverride
      ),
      starter1y: readPriceEnv(
        ['VITE_PRICE_STARTER_1Y', 'PRICE_STARTER_1Y', 'VITE_PLAN_STARTER_PRICE'],
        PRICING_DEFAULTS.plans.starter1y,
        envOverride
      ),
      team2y: readPriceEnv(
        ['VITE_PRICE_TEAM_2Y', 'PRICE_TEAM_2Y', 'VITE_PLAN_TEAM_PRICE'],
        PRICING_DEFAULTS.plans.team2y,
        envOverride
      ),
      growing3y: readPriceEnv(
        [
          'VITE_PRICE_GROWING_2Y',
          'PRICE_GROWING_2Y',
          'VITE_PRICE_GROWING_3Y',
          'PRICE_GROWING_3Y',
          'VITE_PLAN_GROWTH_PRICE',
        ],
        PRICING_DEFAULTS.plans.growing3y,
        envOverride
      ),
      enterprise4y: readPriceEnv(
        [
          'VITE_PRICE_ENTERPRISE_2Y',
          'PRICE_ENTERPRISE_2Y',
          'VITE_PRICE_ENTERPRISE_4Y',
          'PRICE_ENTERPRISE_4Y',
          'VITE_PLAN_ENTERPRISE_PRICE',
        ],
        PRICING_DEFAULTS.plans.enterprise4y,
        envOverride
      ),
    },
    seats30d: {
      pack1: readPriceEnv(
        ['VITE_PRICE_SEAT_30D_1', 'PRICE_SEAT_30D_1', 'VITE_MONTHLY_ADDON_1_PRICE'],
        PRICING_DEFAULTS.seats30d.pack1,
        envOverride
      ),
      pack5: readPriceEnv(
        ['VITE_PRICE_SEAT_30D_5', 'PRICE_SEAT_30D_5', 'VITE_MONTHLY_ADDON_5_PRICE'],
        PRICING_DEFAULTS.seats30d.pack5,
        envOverride
      ),
      pack10: readPriceEnv(
        ['VITE_PRICE_SEAT_30D_10', 'PRICE_SEAT_30D_10', 'VITE_MONTHLY_ADDON_10_PRICE'],
        PRICING_DEFAULTS.seats30d.pack10,
        envOverride
      ),
    },
    seatsMultiYear: {
      pack1: readPriceEnv(
        ['VITE_PRICE_SEAT_MULTI_1', 'PRICE_SEAT_MULTI_1', 'VITE_LIFETIME_ADDON_1_PRICE'],
        PRICING_DEFAULTS.seatsMultiYear.pack1,
        envOverride
      ),
      pack5: readPriceEnv(
        ['VITE_PRICE_SEAT_MULTI_5', 'PRICE_SEAT_MULTI_5', 'VITE_LIFETIME_ADDON_5_PRICE'],
        PRICING_DEFAULTS.seatsMultiYear.pack5,
        envOverride
      ),
      pack10: readPriceEnv(
        ['VITE_PRICE_SEAT_MULTI_10', 'PRICE_SEAT_MULTI_10', 'VITE_LIFETIME_ADDON_10_PRICE'],
        PRICING_DEFAULTS.seatsMultiYear.pack10,
        envOverride
      ),
    },
  };
}
