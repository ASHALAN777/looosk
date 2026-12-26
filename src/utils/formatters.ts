import { sanitizeCsvCell } from '../lib/sanitization';
import {
  CurrencyCode,
  DEFAULT_PIPELINE_STAGES,
  DealStage,
  PipelineStageConfig,
  QuoteLineItem,
} from '../types/crm';
import {
  getCurrencyMinorUnits,
  normalizeCurrencyCode,
  roundCurrencyAmount,
} from './currency';

export function computeQuoteTotal(
  items: QuoteLineItem[],
  taxRate: number,
  discount: number,
  currencyCode: CurrencyCode = 'USD'
): number {
  const safeCode = normalizeCurrencyCode(currencyCode, 'USD');
  const subtotal = roundCurrencyAmount(
    items.reduce((s, item) => s + item.quantity * item.unitPrice, 0),
    safeCode
  );
  const afterDiscount = Math.max(
    0,
    subtotal - roundCurrencyAmount(Math.max(0, Number(discount) || 0), safeCode)
  );
  const tax = afterDiscount * (Math.max(0, Math.min(100, Number(taxRate) || 0)) / 100);
  return Math.max(0, roundCurrencyAmount(afterDiscount + tax, safeCode));
}

export function formatCurrency(value: number, currency: CurrencyCode = 'USD'): string {
  const safeVal = Number.isFinite(value) ? value : 0;
  const safeCode = normalizeCurrencyCode(currency, 'USD');
  const minorUnits = getCurrencyMinorUnits(safeCode);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: safeCode,
      minimumFractionDigits: minorUnits,
      maximumFractionDigits: minorUnits,
    }).format(safeVal);
  } catch {
    return `${safeCode} ${safeVal.toFixed(minorUnits)}`;
  }
}

export function formatCompactCurrency(value: number, currency: CurrencyCode = 'USD'): string {
  const safeVal = Number.isFinite(value) ? value : 0;
  const safeCode = normalizeCurrencyCode(currency, 'USD');
  const minorUnits = getCurrencyMinorUnits(safeCode);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: safeCode,
      notation: 'compact',
      maximumFractionDigits: minorUnits === 0 ? 0 : 1,
    }).format(safeVal);
  } catch {
    return `${safeCode} ${safeVal.toFixed(minorUnits)}`;
  }
}

export function getStageProbability(
  stage: DealStage,
  stages: PipelineStageConfig[] = DEFAULT_PIPELINE_STAGES
): number {
  return stages.find((s) => s.stage === stage)?.defaultProbability ?? 15;
}

export function getStageStatus(
  stage: DealStage,
  stages: PipelineStageConfig[] = DEFAULT_PIPELINE_STAGES
): 'Open' | 'Won' | 'Lost' {
  const found = stages.find((s) => s.stage === stage);
  if (found) {
    if (found.kind === 'won') return 'Won';
    if (found.kind === 'lost') return 'Lost';
    return 'Open';
  }
  if (stage === 'Closed Won') return 'Won';
  if (stage === 'Closed Lost') return 'Lost';
  return 'Open';
}

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

export function offsetDaysISO(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Validates and normalizes a value for use in `<input type="date">`.
 * Returns `''` for undefined, null, empty, or invalid dates (never fabricates a date).
 */
export function normalizeDateInputValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    return value.toISOString().slice(0, 10);
  }
  const raw = String(value).trim();
  if (!raw || raw.toLowerCase() === 'undefined' || raw.toLowerCase() === 'null') return '';
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return '';
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function formatShortDate(isoDate: string): string {
  if (!isoDate) return '—';
  const parsed = new Date(isoDate.length === 10 ? `${isoDate}T12:00:00` : isoDate);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(parsed);
}

export function isOverdue(isoDate: string): boolean {
  if (!isoDate) return false;
  return isoDate.slice(0, 10) < todayISO();
}

export function isDueToday(isoDate: string): boolean {
  if (!isoDate) return false;
  return isoDate.slice(0, 10) === todayISO();
}

export function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function clampString(value: string, max: number): string {
  return value.trim().slice(0, max);
}

export function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 128) || `rec_${Date.now()}`;
}

export function generateRecordId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function downloadCSV(filename: string, headers: string[], rows: (string | number)[][]) {
  const csvContent = [
    headers.map((h) => sanitizeCsvCell(h)).join(','),
    ...rows.map((row) => row.map((cell) => sanitizeCsvCell(cell)).join(',')),
  ].join('\n');

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function parseSimpleCSV(text: string): Record<string, string>[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const splitLine = (line: string): string[] => {
    const out: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    out.push(current.trim());
    return out;
  };

  const headers = splitLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, ''));
  return lines.slice(1).map((line) => {
    const cells = splitLine(line);
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = cells[idx] ?? '';
    });
    return obj;
  });
}
