import { describe, expect, it } from 'vitest';
import {
  clampString,
  computeQuoteTotal,
  formatCompactCurrency,
  formatCurrency,
  formatShortDate,
  generateRecordId,
  getInitials,
  getStageProbability,
  getStageStatus,
  isDueToday,
  isOverdue,
  offsetDaysISO,
  parseSimpleCSV,
  sanitizeId,
  todayISO,
} from '../../src/utils/formatters';

describe('CRM helper calculations, validation & CSV utilities', () => {
  it('computes quote totals accurately with quantity, discount, tax clamping, and rounding', () => {
    const total = computeQuoteTotal(
      [
        { id: '1', description: 'Setup', quantity: 2, unitPrice: 500 },
        { id: '2', description: 'Retainer', quantity: 1, unitPrice: 1000 },
      ],
      10,
      200
    );
    expect(total).toBe(1980);

    // Clamps taxRate > 100 to 100% and taxRate < 0 to 0%
    expect(computeQuoteTotal([{ id: '1', description: 'Item', quantity: 1, unitPrice: 100 }], 250, 0)).toBe(
      200
    );
    expect(computeQuoteTotal([{ id: '1', description: 'Item', quantity: 1, unitPrice: 100 }], -20, 0)).toBe(
      100
    );
  });

  it('never returns a negative quote total when discount exceeds subtotal', () => {
    const total = computeQuoteTotal(
      [{ id: '1', description: 'Starter', quantity: 1, unitPrice: 100 }],
      8,
      500
    );
    expect(total).toBe(0);
  });

  it('maps pipeline stages to default probability and status', () => {
    expect(getStageProbability('Closed Won')).toBe(100);
    expect(getStageProbability('Unknown Stage')).toBe(15);
    expect(getStageStatus('Closed Won')).toBe('Won');
    expect(getStageStatus('Closed Lost')).toBe('Lost');
    expect(getStageStatus('Discovery')).toBe('Open');
  });

  it('formats currency, compact currency, dates, and due-date indicators safely', () => {
    expect(formatCurrency(12500, 'USD')).toBe('$12,500.00');
    expect(formatCurrency(Number.NaN, 'USD')).toBe('$0.00');
    expect(formatCurrency(150000, 'JPY')).toBe('¥150,000');
    expect(formatCurrency(12.345, 'KWD')).toContain('12.345');
    expect(formatCurrency(999.5, 'INR')).toContain('999.50');
    expect(formatCompactCurrency(1_500_000, 'USD')).toBe('$1.5M');
    expect(formatCompactCurrency(150_000, 'JPY')).toBe('¥150K');
    expect(computeQuoteTotal([{ id: '1', description: 'Yen item', quantity: 3, unitPrice: 1234.6 }], 10, 0, 'JPY')).toBe(4074);
    expect(computeQuoteTotal([{ id: '1', description: 'Dinar item', quantity: 1, unitPrice: 10.125 }], 0, 0.005, 'KWD')).toBe(10.12);
    expect(formatShortDate('')).toBe('—');
    expect(formatShortDate('2026-11-21')).toContain('Nov');

    expect(isOverdue(offsetDaysISO(-2))).toBe(true);
    expect(isOverdue(offsetDaysISO(2))).toBe(false);
    expect(isDueToday(todayISO())).toBe(true);
    expect(isDueToday(offsetDaysISO(1))).toBe(false);
  });

  it('computes initials, clamps strings, generates IDs, and sanitizes document IDs', () => {
    expect(getInitials('Maya Lin')).toBe('ML');
    expect(getInitials('Kestrel')).toBe('KE');
    expect(getInitials('   ')).toBe('?');
    expect(clampString('  hello world  ', 5)).toBe('hello');
    expect(sanitizeId('cmp/../../evil?id=1')).toBe('cmpevilid1');
    expect(sanitizeId('!@#$')).toMatch(/^rec_\d+$/);
    expect(generateRecordId('cnt')).toMatch(/^cnt_[a-z0-9]+_[a-z0-9]+$/);
  });

  it('parses simple CSV strings including quoted commas, escaped quotes, and header-only inputs', () => {
    expect(parseSimpleCSV('')).toEqual([]);
    expect(parseSimpleCSV('Name,Email')).toEqual([]);

    const rows = parseSimpleCSV(
      `First Name,Notes\nAlice,"Met at ""TechConf"", interested in Q4"`
    );
    expect(rows).toEqual([
      {
        firstname: 'Alice',
        notes: 'Met at "TechConf", interested in Q4',
      },
    ]);
  });
});
