import { describe, expect, it } from 'vitest';
import {
  ISO_4217_CODES_SET,
  ISO_4217_CURRENCIES,
  convertToBaseCurrency,
  getBaselineRateToBase,
  getCurrencyMinorUnits,
  getCurrencyPlaceholder,
  getCurrencyStep,
  getSortedCurrencies,
  isValidIsoCurrencyCode,
  normalizeCurrencyCode,
  roundCurrencyAmount,
} from '../../src/utils/currency';

describe('ISO 4217 Multi-Currency Registry & Precision Helpers', () => {
  it('provides a complete deduplicated registry of active circulating ISO 4217 currencies', () => {
    expect(ISO_4217_CURRENCIES.length).toBeGreaterThanOrEqual(150);
    expect(ISO_4217_CODES_SET.size).toBe(ISO_4217_CURRENCIES.length);
    expect(isValidIsoCurrencyCode('USD')).toBe(true);
    expect(isValidIsoCurrencyCode('inr')).toBe(true);
    expect(isValidIsoCurrencyCode('KWD')).toBe(true);
    expect(isValidIsoCurrencyCode('JPY')).toBe(true);
    expect(isValidIsoCurrencyCode('BTC')).toBe(false);
    expect(normalizeCurrencyCode('  eur ', 'USD')).toBe('EUR');
    expect(normalizeCurrencyCode('INVALID', 'INR')).toBe('INR');
  });

  it('returns exact ISO 4217 minor units, input steps, placeholders, and rounding', () => {
    // 0-decimal currencies
    for (const code of ['JPY', 'KRW', 'VND', 'CLP']) {
      expect(getCurrencyMinorUnits(code)).toBe(0);
      expect(getCurrencyStep(code)).toBe('1');
      expect(getCurrencyPlaceholder(code)).toBe('0');
    }
    expect(roundCurrencyAmount(1234.56, 'JPY')).toBe(1235);

    // 3-decimal currencies
    for (const code of ['KWD', 'BHD', 'OMR', 'JOD', 'TND', 'IQD', 'LYD']) {
      expect(getCurrencyMinorUnits(code)).toBe(3);
      expect(getCurrencyStep(code)).toBe('0.001');
      expect(getCurrencyPlaceholder(code)).toBe('0.000');
    }
    expect(roundCurrencyAmount(12.3456, 'KWD')).toBe(12.346);

    // Standard 2-decimal currencies
    for (const code of ['USD', 'EUR', 'GBP', 'INR', 'AED', 'SAR', 'SGD']) {
      expect(getCurrencyMinorUnits(code)).toBe(2);
      expect(getCurrencyStep(code)).toBe('0.01');
      expect(getCurrencyPlaceholder(code)).toBe('0.00');
    }
    expect(roundCurrencyAmount(10.005, 'USD')).toBe(10.01);
  });

  it('pins the workspace base currency first followed by common currencies', () => {
    const { pinned, others } = getSortedCurrencies('INR');
    expect(pinned[0]?.code).toBe('INR');
    expect(pinned.some((c) => c.code === 'USD')).toBe(true);
    expect(pinned.some((c) => c.code === 'KWD')).toBe(true);
    expect(others.some((c) => c.code === 'INR')).toBe(false);
    expect(pinned.length + others.length).toBe(ISO_4217_CURRENCIES.length);
  });

  it('computes triangulated baseline rates and preserves frozen FX snapshots across base currency changes', () => {
    expect(getBaselineRateToBase('USD', 'USD')).toBe(1);
    expect(getBaselineRateToBase('EUR', 'INR')).toBeGreaterThan(50);

    // Legacy record without currencyCode defaults to current workspace base currency at rate 1
    const legacy = convertToBaseCurrency(5000, undefined, undefined, 'INR');
    expect(legacy).toMatchObject({
      baseAmount: 5000,
      convertedFromForeign: false,
      isLegacyBase: false,
      rateUsed: 1,
      effectiveRecordCurrency: 'INR',
    });

    // Foreign record with frozen snapshot matching current base currency
    const foreign = convertToBaseCurrency(
      1000,
      'KWD',
      { rateToBase: 3.257, baseCurrency: 'USD', capturedAt: '2026-12-01T00:00:00.000Z' },
      'USD'
    );
    expect(foreign).toMatchObject({
      baseAmount: 3257,
      convertedFromForeign: true,
      isLegacyBase: false,
      rateUsed: 3.257,
      effectiveRecordCurrency: 'KWD',
      snapshotBaseCurrency: 'USD',
    });

    // Admin switches workspace base currency to EUR later: frozen snapshot remains untouched and is flagged isLegacyBase
    const shiftedBase = convertToBaseCurrency(
      1000,
      'KWD',
      { rateToBase: 3.257, baseCurrency: 'USD', capturedAt: '2026-12-01T00:00:00.000Z' },
      'EUR'
    );
    expect(shiftedBase).toMatchObject({
      baseAmount: 3257,
      convertedFromForeign: true,
      isLegacyBase: true,
      rateUsed: 3.257,
      effectiveRecordCurrency: 'KWD',
      snapshotBaseCurrency: 'USD',
    });
  });
});
