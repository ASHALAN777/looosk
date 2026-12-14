export type CurrencyMinorUnit = 0 | 2 | 3;

export interface CurrencyDefinition {
  code: string;
  name: string;
  symbol: string;
  minorUnit: CurrencyMinorUnit;
}

export interface ExchangeRateSnapshot {
  rateToBase: number;
  baseCurrency: string;
  capturedAt: string;
}

export interface BaseCurrencyConversion {
  baseAmount: number;
  convertedFromForeign: boolean;
  isLegacyBase: boolean;
  rateUsed: number;
  effectiveRecordCurrency: string;
  snapshotBaseCurrency: string | null;
}

export const PINNED_COMMON_CURRENCIES: readonly string[] = [
  'USD',
  'EUR',
  'GBP',
  'INR',
  'JPY',
  'KWD',
  'AED',
  'SAR',
  'SGD',
  'AUD',
  'CAD',
  'CHF',
  'CNY',
  'KRW',
];

/**
 * Comprehensive active ISO 4217 circulating currency registry (~155 currencies)
 * with exact ISO minor-unit decimal precision (0, 2, or 3).
 */
export const ISO_4217_CURRENCIES: readonly CurrencyDefinition[] = [
  // ── 0-decimal currencies ──
  { code: 'BIF', name: 'Burundian Franc', symbol: 'FBu', minorUnit: 0 },
  { code: 'CLP', name: 'Chilean Peso', symbol: '$', minorUnit: 0 },
  { code: 'DJF', name: 'Djiboutian Franc', symbol: 'Fdj', minorUnit: 0 },
  { code: 'GNF', name: 'Guinean Franc', symbol: 'FG', minorUnit: 0 },
  { code: 'ISK', name: 'Icelandic Króna', symbol: 'kr', minorUnit: 0 },
  { code: 'JPY', name: 'Japanese Yen', symbol: '¥', minorUnit: 0 },
  { code: 'KMF', name: 'Comorian Franc', symbol: 'CF', minorUnit: 0 },
  { code: 'KRW', name: 'South Korean Won', symbol: '₩', minorUnit: 0 },
  { code: 'PYG', name: 'Paraguayan Guaraní', symbol: '₲', minorUnit: 0 },
  { code: 'RWF', name: 'Rwandan Franc', symbol: 'RF', minorUnit: 0 },
  { code: 'UGX', name: 'Ugandan Shilling', symbol: 'USh', minorUnit: 0 },
  { code: 'VND', name: 'Vietnamese Đồng', symbol: '₫', minorUnit: 0 },
  { code: 'VUV', name: 'Vanuatu Vatu', symbol: 'VT', minorUnit: 0 },
  { code: 'XAF', name: 'Central African CFA Franc', symbol: 'FCFA', minorUnit: 0 },
  { code: 'XOF', name: 'West African CFA Franc', symbol: 'CFA', minorUnit: 0 },
  { code: 'XPF', name: 'CFP Franc', symbol: '₣', minorUnit: 0 },

  // ── 3-decimal currencies ──
  { code: 'BHD', name: 'Bahraini Dinar', symbol: 'د.ب', minorUnit: 3 },
  { code: 'IQD', name: 'Iraqi Dinar', symbol: 'ع.د', minorUnit: 3 },
  { code: 'JOD', name: 'Jordanian Dinar', symbol: 'د.أ', minorUnit: 3 },
  { code: 'KWD', name: 'Kuwaiti Dinar', symbol: 'د.ك', minorUnit: 3 },
  { code: 'LYD', name: 'Libyan Dinar', symbol: 'ل.د', minorUnit: 3 },
  { code: 'OMR', name: 'Omani Rial', symbol: 'ر.ع.', minorUnit: 3 },
  { code: 'TND', name: 'Tunisian Dinar', symbol: 'د.ت', minorUnit: 3 },

  // ── 2-decimal standard currencies ──
  { code: 'AED', name: 'UAE Dirham', symbol: 'د.إ', minorUnit: 2 },
  { code: 'AFN', name: 'Afghan Afghani', symbol: '؋', minorUnit: 2 },
  { code: 'ALL', name: 'Albanian Lek', symbol: 'L', minorUnit: 2 },
  { code: 'AMD', name: 'Armenian Dram', symbol: '֏', minorUnit: 2 },
  { code: 'ANG', name: 'Netherlands Antillean Guilder', symbol: 'ƒ', minorUnit: 2 },
  { code: 'AOA', name: 'Angolan Kwanza', symbol: 'Kz', minorUnit: 2 },
  { code: 'ARS', name: 'Argentine Peso', symbol: '$', minorUnit: 2 },
  { code: 'AUD', name: 'Australian Dollar', symbol: 'A$', minorUnit: 2 },
  { code: 'AWG', name: 'Aruban Florin', symbol: 'ƒ', minorUnit: 2 },
  { code: 'AZN', name: 'Azerbaijani Manat', symbol: '₼', minorUnit: 2 },
  { code: 'BAM', name: 'Bosnia-Herzegovina Convertible Mark', symbol: 'KM', minorUnit: 2 },
  { code: 'BBD', name: 'Barbadian Dollar', symbol: 'Bds$', minorUnit: 2 },
  { code: 'BDT', name: 'Bangladeshi Taka', symbol: '৳', minorUnit: 2 },
  { code: 'BGN', name: 'Bulgarian Lev', symbol: 'лв', minorUnit: 2 },
  { code: 'BMD', name: 'Bermudian Dollar', symbol: '$', minorUnit: 2 },
  { code: 'BND', name: 'Brunei Dollar', symbol: 'B$', minorUnit: 2 },
  { code: 'BOB', name: 'Bolivian Boliviano', symbol: 'Bs.', minorUnit: 2 },
  { code: 'BRL', name: 'Brazilian Real', symbol: 'R$', minorUnit: 2 },
  { code: 'BSD', name: 'Bahamian Dollar', symbol: '$', minorUnit: 2 },
  { code: 'BTN', name: 'Bhutanese Ngultrum', symbol: 'Nu.', minorUnit: 2 },
  { code: 'BWP', name: 'Botswanan Pula', symbol: 'P', minorUnit: 2 },
  { code: 'BYN', name: 'Belarusian Ruble', symbol: 'Br', minorUnit: 2 },
  { code: 'BZD', name: 'Belize Dollar', symbol: 'BZ$', minorUnit: 2 },
  { code: 'CAD', name: 'Canadian Dollar', symbol: 'CA$', minorUnit: 2 },
  { code: 'CDF', name: 'Congolese Franc', symbol: 'FC', minorUnit: 2 },
  { code: 'CHF', name: 'Swiss Franc', symbol: 'CHF', minorUnit: 2 },
  { code: 'CNY', name: 'Chinese Yuan', symbol: '¥', minorUnit: 2 },
  { code: 'COP', name: 'Colombian Peso', symbol: '$', minorUnit: 2 },
  { code: 'CRC', name: 'Costa Rican Colón', symbol: '₡', minorUnit: 2 },
  { code: 'CUP', name: 'Cuban Peso', symbol: '$', minorUnit: 2 },
  { code: 'CVE', name: 'Cape Verdean Escudo', symbol: '$', minorUnit: 2 },
  { code: 'CZK', name: 'Czech Koruna', symbol: 'Kč', minorUnit: 2 },
  { code: 'DKK', name: 'Danish Krone', symbol: 'kr', minorUnit: 2 },
  { code: 'DOP', name: 'Dominican Peso', symbol: 'RD$', minorUnit: 2 },
  { code: 'DZD', name: 'Algerian Dinar', symbol: 'د.ج', minorUnit: 2 },
  { code: 'EGP', name: 'Egyptian Pound', symbol: 'E£', minorUnit: 2 },
  { code: 'ERN', name: 'Eritrean Nakfa', symbol: 'Nfk', minorUnit: 2 },
  { code: 'ETB', name: 'Ethiopian Birr', symbol: 'Br', minorUnit: 2 },
  { code: 'EUR', name: 'Euro', symbol: '€', minorUnit: 2 },
  { code: 'FJD', name: 'Fijian Dollar', symbol: 'FJ$', minorUnit: 2 },
  { code: 'FKP', name: 'Falkland Islands Pound', symbol: '£', minorUnit: 2 },
  { code: 'GBP', name: 'British Pound Sterling', symbol: '£', minorUnit: 2 },
  { code: 'GEL', name: 'Georgian Lari', symbol: '₾', minorUnit: 2 },
  { code: 'GHS', name: 'Ghanaian Cedi', symbol: '₵', minorUnit: 2 },
  { code: 'GIP', name: 'Gibraltar Pound', symbol: '£', minorUnit: 2 },
  { code: 'GMD', name: 'Gambian Dalasi', symbol: 'D', minorUnit: 2 },
  { code: 'GTQ', name: 'Guatemalan Quetzal', symbol: 'Q', minorUnit: 2 },
  { code: 'GYD', name: 'Guyanaese Dollar', symbol: '$', minorUnit: 2 },
  { code: 'HKD', name: 'Hong Kong Dollar', symbol: 'HK$', minorUnit: 2 },
  { code: 'HNL', name: 'Honduran Lempira', symbol: 'L', minorUnit: 2 },
  { code: 'HTG', name: 'Haitian Gourde', symbol: 'G', minorUnit: 2 },
  { code: 'HUF', name: 'Hungarian Forint', symbol: 'Ft', minorUnit: 2 },
  { code: 'IDR', name: 'Indonesian Rupiah', symbol: 'Rp', minorUnit: 2 },
  { code: 'ILS', name: 'Israeli New Shekel', symbol: '₪', minorUnit: 2 },
  { code: 'INR', name: 'Indian Rupee', symbol: '₹', minorUnit: 2 },
  { code: 'IRR', name: 'Iranian Rial', symbol: '﷼', minorUnit: 2 },
  { code: 'JMD', name: 'Jamaican Dollar', symbol: 'J$', minorUnit: 2 },
  { code: 'KES', name: 'Kenyan Shilling', symbol: 'KSh', minorUnit: 2 },
  { code: 'KGS', name: 'Kyrgystani Som', symbol: 'с', minorUnit: 2 },
  { code: 'KHR', name: 'Cambodian Riel', symbol: '៛', minorUnit: 2 },
  { code: 'KPW', name: 'North Korean Won', symbol: '₩', minorUnit: 2 },
  { code: 'KYD', name: 'Cayman Islands Dollar', symbol: '$', minorUnit: 2 },
  { code: 'KZT', name: 'Kazakhstani Tenge', symbol: '₸', minorUnit: 2 },
  { code: 'LAK', name: 'Laotian Kip', symbol: '₭', minorUnit: 2 },
  { code: 'LBP', name: 'Lebanese Pound', symbol: 'ل.ل', minorUnit: 2 },
  { code: 'LKR', name: 'Sri Lankan Rupee', symbol: 'Rs', minorUnit: 2 },
  { code: 'LRD', name: 'Liberian Dollar', symbol: '$', minorUnit: 2 },
  { code: 'LSL', name: 'Lesotho Loti', symbol: 'L', minorUnit: 2 },
  { code: 'MAD', name: 'Moroccan Dirham', symbol: 'د.م.', minorUnit: 2 },
  { code: 'MDL', name: 'Moldovan Leu', symbol: 'L', minorUnit: 2 },
  { code: 'MGA', name: 'Malagasy Ariary', symbol: 'Ar', minorUnit: 2 },
  { code: 'MKD', name: 'Macedonian Denar', symbol: 'ден', minorUnit: 2 },
  { code: 'MMK', name: 'Myanma Kyat', symbol: 'K', minorUnit: 2 },
  { code: 'MNT', name: 'Mongolian Tugrik', symbol: '₮', minorUnit: 2 },
  { code: 'MOP', name: 'Macanese Pataca', symbol: 'MOP$', minorUnit: 2 },
  { code: 'MRU', name: 'Mauritanian Ouguiya', symbol: 'UM', minorUnit: 2 },
  { code: 'MUR', name: 'Mauritian Rupee', symbol: '₨', minorUnit: 2 },
  { code: 'MVR', name: 'Maldivian Rufiyaa', symbol: 'Rf', minorUnit: 2 },
  { code: 'MWK', name: 'Malawian Kwacha', symbol: 'MK', minorUnit: 2 },
  { code: 'MXN', name: 'Mexican Peso', symbol: 'MX$', minorUnit: 2 },
  { code: 'MYR', name: 'Malaysian Ringgit', symbol: 'RM', minorUnit: 2 },
  { code: 'MZN', name: 'Mozambican Metical', symbol: 'MT', minorUnit: 2 },
  { code: 'NAD', name: 'Namibian Dollar', symbol: '$', minorUnit: 2 },
  { code: 'NGN', name: 'Nigerian Naira', symbol: '₦', minorUnit: 2 },
  { code: 'NIO', name: 'Nicaraguan Córdoba', symbol: 'C$', minorUnit: 2 },
  { code: 'NOK', name: 'Norwegian Krone', symbol: 'kr', minorUnit: 2 },
  { code: 'NPR', name: 'Nepalese Rupee', symbol: '₨', minorUnit: 2 },
  { code: 'NZD', name: 'New Zealand Dollar', symbol: 'NZ$', minorUnit: 2 },
  { code: 'PAB', name: 'Panamanian Balboa', symbol: 'B/.', minorUnit: 2 },
  { code: 'PEN', name: 'Peruvian Sol', symbol: 'S/', minorUnit: 2 },
  { code: 'PGK', name: 'Papua New Guinean Kina', symbol: 'K', minorUnit: 2 },
  { code: 'PHP', name: 'Philippine Peso', symbol: '₱', minorUnit: 2 },
  { code: 'PKR', name: 'Pakistani Rupee', symbol: '₨', minorUnit: 2 },
  { code: 'PLN', name: 'Polish Złoty', symbol: 'zł', minorUnit: 2 },
  { code: 'QAR', name: 'Qatari Rial', symbol: 'ر.ق', minorUnit: 2 },
  { code: 'RON', name: 'Romanian Leu', symbol: 'lei', minorUnit: 2 },
  { code: 'RSD', name: 'Serbian Dinar', symbol: 'дин.', minorUnit: 2 },
  { code: 'RUB', name: 'Russian Ruble', symbol: '₽', minorUnit: 2 },
  { code: 'SAR', name: 'Saudi Riyal', symbol: '﷼', minorUnit: 2 },
  { code: 'SBD', name: 'Solomon Islands Dollar', symbol: '$', minorUnit: 2 },
  { code: 'SCR', name: 'Seychellois Rupee', symbol: '₨', minorUnit: 2 },
  { code: 'SDG', name: 'Sudanese Pound', symbol: 'ج.س.', minorUnit: 2 },
  { code: 'SEK', name: 'Swedish Krona', symbol: 'kr', minorUnit: 2 },
  { code: 'SGD', name: 'Singapore Dollar', symbol: 'S$', minorUnit: 2 },
  { code: 'SHP', name: 'Saint Helena Pound', symbol: '£', minorUnit: 2 },
  { code: 'SLE', name: 'Sierra Leonean Leone', symbol: 'Le', minorUnit: 2 },
  { code: 'SOS', name: 'Somali Shilling', symbol: 'Sh', minorUnit: 2 },
  { code: 'SRD', name: 'Surinamese Dollar', symbol: '$', minorUnit: 2 },
  { code: 'SSP', name: 'South Sudanese Pound', symbol: '£', minorUnit: 2 },
  { code: 'STN', name: 'São Tomé and Príncipe Dobra', symbol: 'Db', minorUnit: 2 },
  { code: 'SYP', name: 'Syrian Pound', symbol: '£', minorUnit: 2 },
  { code: 'SZL', name: 'Swazi Lilangeni', symbol: 'L', minorUnit: 2 },
  { code: 'THB', name: 'Thai Baht', symbol: '฿', minorUnit: 2 },
  { code: 'TJS', name: 'Tajikistani Somoni', symbol: 'SM', minorUnit: 2 },
  { code: 'TMT', name: 'Turkmenistani Manat', symbol: 'm', minorUnit: 2 },
  { code: 'TOP', name: 'Tongan Paʻanga', symbol: 'T$', minorUnit: 2 },
  { code: 'TRY', name: 'Turkish Lira', symbol: '₺', minorUnit: 2 },
  { code: 'TTD', name: 'Trinidad & Tobago Dollar', symbol: 'TT$', minorUnit: 2 },
  { code: 'TWD', name: 'New Taiwan Dollar', symbol: 'NT$', minorUnit: 2 },
  { code: 'TZS', name: 'Tanzanian Shilling', symbol: 'TSh', minorUnit: 2 },
  { code: 'UAH', name: 'Ukrainian Hryvnia', symbol: '₴', minorUnit: 2 },
  { code: 'USD', name: 'US Dollar', symbol: '$', minorUnit: 2 },
  { code: 'UYU', name: 'Uruguayan Peso', symbol: '$U', minorUnit: 2 },
  { code: 'UZS', name: 'Uzbekistani Som', symbol: 'soʻm', minorUnit: 2 },
  { code: 'VES', name: 'Venezuelan Bolívar Soberano', symbol: 'Bs.S', minorUnit: 2 },
  { code: 'WST', name: 'Samoan Tala', symbol: 'WS$', minorUnit: 2 },
  { code: 'XCD', name: 'East Caribbean Dollar', symbol: 'EC$', minorUnit: 2 },
  { code: 'XCG', name: 'Caribbean Guilder', symbol: 'Cg', minorUnit: 2 },
  { code: 'YER', name: 'Yemeni Rial', symbol: '﷼', minorUnit: 2 },
  { code: 'ZAR', name: 'South African Rand', symbol: 'R', minorUnit: 2 },
  { code: 'ZMW', name: 'Zambian Kwacha', symbol: 'ZK', minorUnit: 2 },
  { code: 'ZWG', name: 'Zimbabwe Gold', symbol: 'ZiG', minorUnit: 2 },
];

const CURRENCY_BY_CODE = new Map<string, CurrencyDefinition>(
  ISO_4217_CURRENCIES.map((c) => [c.code, c])
);

export const ISO_4217_CODES_SET: ReadonlySet<string> = new Set(
  ISO_4217_CURRENCIES.map((c) => c.code)
);

export function normalizeCurrencyCode(code: unknown, fallback = 'USD'): string {
  if (typeof code === 'string') {
    const clean = code.trim().toUpperCase();
    if (ISO_4217_CODES_SET.has(clean)) {
      return clean;
    }
  }
  const fb = typeof fallback === 'string' ? fallback.trim().toUpperCase() : 'USD';
  return ISO_4217_CODES_SET.has(fb) ? fb : 'USD';
}

export function isValidIsoCurrencyCode(code: unknown): code is string {
  if (typeof code !== 'string') return false;
  return ISO_4217_CODES_SET.has(code.trim().toUpperCase());
}

export function getCurrencyMeta(code: unknown): CurrencyDefinition {
  const normalized = normalizeCurrencyCode(code, 'USD');
  return CURRENCY_BY_CODE.get(normalized)!;
}

export function getCurrencyMinorUnits(code: unknown): CurrencyMinorUnit {
  return getCurrencyMeta(code).minorUnit;
}

export function getCurrencyStep(code: unknown): '1' | '0.01' | '0.001' {
  const minor = getCurrencyMinorUnits(code);
  if (minor === 0) return '1';
  if (minor === 3) return '0.001';
  return '0.01';
}

export function getCurrencyPlaceholder(code: unknown): string {
  const minor = getCurrencyMinorUnits(code);
  if (minor === 0) return '0';
  if (minor === 3) return '0.000';
  return '0.00';
}

export function roundCurrencyAmount(amount: number, code: unknown): number {
  const safe = Number.isFinite(amount) ? amount : 0;
  const minor = getCurrencyMinorUnits(code);
  const factor = Math.pow(10, minor);
  return Math.round((safe + Number.EPSILON) * factor) / factor;
}

export function roundFxRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1;
  return Math.round(rate * 1_000_000) / 1_000_000;
}

export function formatCurrencyOptionLabel(def: CurrencyDefinition): string {
  return `${def.code} (${def.symbol}) — ${def.name}`;
}

export function getSortedCurrencies(baseCurrency = 'USD'): {
  pinned: CurrencyDefinition[];
  others: CurrencyDefinition[];
} {
  const normalizedBase = normalizeCurrencyCode(baseCurrency, 'USD');
  const pinnedOrder = [
    normalizedBase,
    ...PINNED_COMMON_CURRENCIES.filter((c) => c !== normalizedBase),
  ];
  const pinnedSet = new Set(pinnedOrder);
  const pinned = pinnedOrder
    .map((code) => CURRENCY_BY_CODE.get(code))
    .filter((item): item is CurrencyDefinition => Boolean(item));
  const others = ISO_4217_CURRENCIES.filter((c) => !pinnedSet.has(c.code)).sort((a, b) =>
    a.code.localeCompare(b.code)
  );
  return { pinned, others };
}

/**
 * Built-in offline reference units per 1 USD for all active ISO 4217 currencies
 * so FX pre-fill and triangulation always succeed offline or in demo mode.
 */
export const BASELINE_UNITS_PER_USD: Readonly<Record<string, number>> = {
  USD: 1,
  EUR: 0.92,
  GBP: 0.79,
  INR: 84.5,
  JPY: 153.5,
  KWD: 0.307,
  BHD: 0.376,
  OMR: 0.385,
  JOD: 0.709,
  TND: 3.12,
  IQD: 1310,
  LYD: 4.82,
  AED: 3.6725,
  SAR: 3.75,
  QAR: 3.64,
  SGD: 1.34,
  AUD: 1.54,
  CAD: 1.39,
  CHF: 0.88,
  CNY: 7.24,
  HKD: 7.78,
  KRW: 1395,
  TWD: 32.4,
  NZD: 1.69,
  SEK: 10.85,
  NOK: 11.05,
  DKK: 6.86,
  PLN: 4.05,
  CZK: 23.6,
  HUF: 382,
  RON: 4.58,
  BGN: 1.8,
  CHF_ALT: 0.88,
  TRY: 34.4,
  ZAR: 18.1,
  BRL: 5.75,
  MXN: 20.1,
  ARS: 995,
  CLP: 970,
  COP: 4380,
  PEN: 3.77,
  UYU: 42.1,
  PHP: 58.6,
  IDR: 15850,
  MYR: 4.44,
  THB: 34.3,
  VND: 25350,
  PKR: 278,
  BDT: 119.5,
  LKR: 293,
  NPR: 135.2,
  ILS: 3.72,
  EGP: 49.4,
  MAD: 9.95,
  NGN: 1660,
  KES: 129,
  GHS: 16.1,
  UGX: 3670,
  TZS: 2660,
  RWF: 1365,
  ETB: 121,
  XOF: 603,
  XAF: 603,
  XPF: 110,
  ISK: 138,
  RUB: 98,
  UAH: 41.3,
  KZT: 495,
  GEL: 2.72,
  AZN: 1.7,
  AMD: 388,
  UZS: 12800,
  AFN: 68,
  ALL: 92,
  ANG: 1.79,
  XCG: 1.79,
  AOA: 912,
  AWG: 1.79,
  BAM: 1.8,
  BBD: 2.0,
  BIF: 2910,
  BMD: 1.0,
  BND: 1.34,
  BOB: 6.91,
  BSD: 1.0,
  BTN: 84.5,
  BWP: 13.5,
  BYN: 3.28,
  BZD: 2.0,
  CDF: 2850,
  CRC: 512,
  CUP: 24,
  CVE: 101.5,
  DJF: 177.7,
  DOP: 60.2,
  DZD: 133.5,
  ERN: 15,
  FJD: 2.26,
  FKP: 0.79,
  GIP: 0.79,
  GMD: 70.5,
  GNF: 8600,
  GTQ: 7.72,
  GYD: 209,
  HNL: 25.1,
  HTG: 131,
  IRR: 42000,
  JMD: 158,
  KGS: 86.2,
  KHR: 4065,
  KMF: 453,
  KPW: 900,
  KYD: 0.833,
  LAK: 21900,
  LBP: 89500,
  LRD: 192,
  LSL: 18.1,
  MDL: 18.0,
  MGA: 4630,
  MKD: 56.6,
  MMK: 2100,
  MNT: 3410,
  MOP: 8.01,
  MRU: 39.7,
  MUR: 46.5,
  MVR: 15.4,
  MWK: 1735,
  MZN: 63.9,
  NAD: 18.1,
  NIO: 36.8,
  PAB: 1.0,
  PGK: 3.98,
  PYG: 7780,
  RSD: 108,
  SBD: 8.45,
  SCR: 13.8,
  SDG: 601,
  SHP: 0.79,
  SLE: 22.6,
  SOS: 571,
  SRD: 35.2,
  SSP: 3350,
  STN: 22.5,
  SYP: 13000,
  SZL: 18.1,
  TJS: 10.7,
  TMT: 3.5,
  TOP: 2.36,
  TTD: 6.78,
  VES: 45.2,
  VUV: 120,
  WST: 2.75,
  XCD: 2.7,
  YER: 250,
  ZMW: 26.8,
  ZWG: 25.5,
};

/**
 * Computes offline fallback FX rate: how many units of `baseCurrency` 1 unit of `fromCurrency` equals.
 */
export function getBaselineRateToBase(fromCurrency: string, baseCurrency: string): number {
  const from = normalizeCurrencyCode(fromCurrency, 'USD');
  const base = normalizeCurrencyCode(baseCurrency, 'USD');
  if (from === base) return 1;
  const fromPerUsd = BASELINE_UNITS_PER_USD[from] ?? 1;
  const basePerUsd = BASELINE_UNITS_PER_USD[base] ?? 1;
  if (!fromPerUsd || !basePerUsd) return 1;
  return roundFxRate(basePerUsd / fromPerUsd);
}

/**
 * Converts a monetary amount on a Deal, Quote, or Invoice into the workspace's current base currency
 * using its frozen `exchangeRateSnapshot` (never auto-mutated when rates shift).
 *
 * Legacy records without `currencyCode` are treated as denominated in `workspaceBaseCurrency` (rate 1).
 * If a workspace admin later changes `workspaceBaseCurrency`, records whose frozen snapshot targeted
 * the previous base currency preserve their frozen `rateToBase` and are flagged `isLegacyBase: true`.
 */
export function convertToBaseCurrency(
  amount: number,
  recordCurrency: string | undefined | null,
  snapshot: ExchangeRateSnapshot | undefined | null,
  workspaceBaseCurrency: string | undefined | null
): BaseCurrencyConversion {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const currentBase = normalizeCurrencyCode(workspaceBaseCurrency, 'USD');
  const effectiveRecordCurrency = recordCurrency
    ? normalizeCurrencyCode(recordCurrency, currentBase)
    : currentBase;

  if (effectiveRecordCurrency === currentBase && !snapshot) {
    return {
      baseAmount: roundCurrencyAmount(safeAmount, currentBase),
      convertedFromForeign: false,
      isLegacyBase: false,
      rateUsed: 1,
      effectiveRecordCurrency,
      snapshotBaseCurrency: null,
    };
  }

  if (effectiveRecordCurrency === currentBase && snapshot && normalizeCurrencyCode(snapshot.baseCurrency, currentBase) === currentBase) {
    return {
      baseAmount: roundCurrencyAmount(safeAmount, currentBase),
      convertedFromForeign: false,
      isLegacyBase: false,
      rateUsed: 1,
      effectiveRecordCurrency,
      snapshotBaseCurrency: currentBase,
    };
  }

  if (snapshot && Number.isFinite(snapshot.rateToBase) && snapshot.rateToBase > 0) {
    const snapBase = normalizeCurrencyCode(snapshot.baseCurrency, currentBase);
    const isLegacyBase = snapBase !== currentBase;
    const rateUsed = snapshot.rateToBase;
    return {
      baseAmount: roundCurrencyAmount(safeAmount * rateUsed, currentBase),
      convertedFromForeign: effectiveRecordCurrency !== currentBase,
      isLegacyBase,
      rateUsed,
      effectiveRecordCurrency,
      snapshotBaseCurrency: snapBase,
    };
  }

  // Fallback if a foreign record was created/imported without an explicit snapshot
  const fallbackRate = getBaselineRateToBase(effectiveRecordCurrency, currentBase);
  return {
    baseAmount: roundCurrencyAmount(safeAmount * fallbackRate, currentBase),
    convertedFromForeign: effectiveRecordCurrency !== currentBase,
    isLegacyBase: false,
    rateUsed: fallbackRate,
    effectiveRecordCurrency,
    snapshotBaseCurrency: currentBase,
  };
}
