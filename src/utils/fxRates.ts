import {
  BASELINE_UNITS_PER_USD,
  getBaselineRateToBase,
  ISO_4217_CODES_SET,
  normalizeCurrencyCode,
  roundFxRate,
} from './currency';

export interface CachedFxRatesResult {
  base: string;
  source: 'live-cached' | 'offline-reference';
  fetchedAt: string;
  rates: Record<string, number>;
}

export interface FxRateToBaseResult {
  rateToBase: number;
  baseCurrency: string;
  fromCurrency: string;
  source: 'live-cached' | 'offline-reference';
  capturedAt: string;
}

const CLIENT_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

const clientFxCache = new Map<
  string,
  {
    expiresAt: number;
    data: CachedFxRatesResult;
  }
>();

function buildLocalOfflineRates(base: string): CachedFxRatesResult {
  const safeBase = normalizeCurrencyCode(base, 'USD');
  const basePerUsd = BASELINE_UNITS_PER_USD[safeBase] ?? 1;
  const rates: Record<string, number> = {};
  for (const code of ISO_4217_CODES_SET) {
    if (code === safeBase) {
      rates[code] = 1;
    } else {
      const codePerUsd = BASELINE_UNITS_PER_USD[code] ?? 1;
      rates[code] = roundFxRate(codePerUsd / (basePerUsd || 1));
    }
  }
  return {
    base: safeBase,
    source: 'offline-reference',
    fetchedAt: new Date().toISOString(),
    rates,
  };
}

/**
 * Fetches FX rates quoted against `baseCurrency` (`1 baseCurrency = rates[code] code`)
 * via our server-side cached proxy `/api/fx-rates`, with a 12-hour client memory cache
 * and built-in offline reference fallback.
 */
export async function fetchFxRatesForBase(
  baseCurrency: string,
  options?: { forceRefresh?: boolean }
): Promise<CachedFxRatesResult> {
  const safeBase = normalizeCurrencyCode(baseCurrency, 'USD');
  const forceRefresh = Boolean(options?.forceRefresh);
  const now = Date.now();
  const cached = clientFxCache.get(safeBase);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.data;
  }

  try {
    const query = forceRefresh
      ? `/api/fx-rates?base=${encodeURIComponent(safeBase)}&refresh=1`
      : `/api/fx-rates?base=${encodeURIComponent(safeBase)}`;
    const response = await fetch(query, { method: 'GET' });
    if (response.ok) {
      const json = (await response.json().catch(() => null)) as {
        ok?: boolean;
        base?: string;
        source?: 'live-cached' | 'offline-reference';
        fetchedAt?: string;
        rates?: Record<string, number>;
      } | null;
      if (json && json.rates && typeof json.rates === 'object') {
        const result: CachedFxRatesResult = {
          base: normalizeCurrencyCode(json.base || safeBase, safeBase),
          source: json.source === 'live-cached' ? 'live-cached' : 'offline-reference',
          fetchedAt: json.fetchedAt || new Date().toISOString(),
          rates: json.rates,
        };
        if (result.source === 'live-cached') {
          clientFxCache.set(safeBase, {
            expiresAt: Date.now() + CLIENT_CACHE_TTL_MS,
            data: result,
          });
        }
        return result;
      }
    }
  } catch {
    // Graceful fallback when server endpoint or network is unavailable
  }

  return buildLocalOfflineRates(safeBase);
}

/**
 * Resolves `rateToBase` (`1 fromCurrency = rateToBase baseCurrency`) for immutable snapshots.
 */
export async function fetchExchangeRateToBase(
  fromCurrency: string,
  baseCurrency: string,
  options?: { forceRefresh?: boolean }
): Promise<FxRateToBaseResult> {
  const from = normalizeCurrencyCode(fromCurrency, 'USD');
  const base = normalizeCurrencyCode(baseCurrency, 'USD');
  if (from === base) {
    return {
      rateToBase: 1,
      baseCurrency: base,
      fromCurrency: from,
      source: 'live-cached',
      capturedAt: new Date().toISOString(),
    };
  }

  const ratesResult = await fetchFxRatesForBase(base, options);
  const foreignPerBase = ratesResult.rates[from];
  const rateToBase =
    typeof foreignPerBase === 'number' && Number.isFinite(foreignPerBase) && foreignPerBase > 0
      ? roundFxRate(1 / foreignPerBase)
      : getBaselineRateToBase(from, base);

  return {
    rateToBase,
    baseCurrency: base,
    fromCurrency: from,
    source: ratesResult.source,
    capturedAt: ratesResult.fetchedAt,
  };
}
