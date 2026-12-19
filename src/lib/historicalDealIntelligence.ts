import { Company, CurrencyCode, Deal } from '../types/crm';
import { UserAccessContext, filterRecordsForStaffVisibility } from './rbac';
import { sanitizeExternalText, wrapUntrustedPromptContext } from './sanitization';

export type SampleTier = 'none' | 'anecdotal' | 'preliminary' | 'useful';

export interface HistoricalDealTarget {
  id?: string;
  title?: string;
  pipelineId?: string;
  companyId?: string;
  industry?: string;
  currencyCode?: CurrencyCode | string;
  value?: number;
  source?: string;
  ownerId?: string;
}

export interface ComparableDealMatch {
  dealId: string;
  title: string;
  status: 'Won' | 'Lost';
  currencyCode: string;
  value: number;
  source?: string;
  lostReason?: string;
  matchedFactors: string[];
  evaluatedFactors: string[];
  similarityRatio: number;
}

export interface HistoricalDealIntelligenceResult {
  sampleSize: number;
  sampleTier: SampleTier;
  sampleClassification: string;
  wonCount: number;
  lostCount: number;
  matches: ComparableDealMatch[];
  verifiedFacts: Array<{ label: string; value: string }>;
  comparativeStats: Array<{ label: string; value: string; note?: string }>;
  suggestedNextActions: Array<{ id: string; label: string; detail: string }>;
  excludedFactors: string[];
  sanitizedAiContext: string;
}

/**
 * Conservative sample classification thresholds — never presents small samples as predictive.
 */
export function classifySampleSize(count: number): {
  tier: SampleTier;
  label: string;
} {
  if (count <= 0) {
    return { tier: 'none', label: 'No comparable historical deals' };
  }
  if (count <= 2) {
    return { tier: 'anecdotal', label: 'Anecdotal observations only' };
  }
  if (count <= 4) {
    return { tier: 'preliminary', label: 'Preliminary directional observations' };
  }
  return {
    tier: 'useful',
    label: 'More useful historical sample; patterns remain indicative, not predictive',
  };
}

function getValueBand(value?: number): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (value < 5000) return 'small';
  if (value < 25000) return 'mid';
  if (value < 100000) return 'upper-mid';
  return 'enterprise';
}

export function analyzeHistoricalDealIntelligence(params: {
  target: HistoricalDealTarget;
  deals: Deal[];
  companies: Company[];
  defaultCurrency: CurrencyCode;
  accessContext: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
}): HistoricalDealIntelligenceResult {
  const authorizedDeals = filterRecordsForStaffVisibility(
    params.deals,
    params.accessContext,
    params.staffVisibilityMode
  );

  const companyIndustryMap = new Map<string, string>();
  for (const co of params.companies) {
    if (co.id && co.industry?.trim()) {
      companyIndustryMap.set(co.id, co.industry.trim().toLowerCase());
    }
  }

  const targetIndustry = (
    params.target.industry?.trim().toLowerCase() ||
    (params.target.companyId ? companyIndustryMap.get(params.target.companyId) : '') ||
    ''
  );
  const targetPipeline = (params.target.pipelineId || '').trim();
  const targetCurrency = (params.target.currencyCode || '').toString().trim().toUpperCase();
  const targetSource = (params.target.source || '').trim().toLowerCase();
  const targetValueBand = getValueBand(params.target.value);
  const targetOwner = (params.target.ownerId || '').trim();

  const closedPool = authorizedDeals.filter(
    (d) => (d.status === 'Won' || d.status === 'Lost') && d.id !== params.target.id
  );

  // Exclude owner factor unless the owner has at least 5 closed historical deals (small sample guardrail)
  const ownerClosedCount = targetOwner
    ? closedPool.filter((d) => d.ownerId === targetOwner).length
    : 0;
  const includeOwnerFactor = Boolean(targetOwner && ownerClosedCount >= 5);

  const excludedFactors: string[] = [];
  if (!targetPipeline) excludedFactors.push('pipeline (missing)');
  if (!targetIndustry) excludedFactors.push('industry (missing)');
  if (!targetCurrency) excludedFactors.push('currency (missing)');
  if (!targetValueBand) excludedFactors.push('value band (missing)');
  if (!targetSource) excludedFactors.push('source (missing)');
  if (!includeOwnerFactor) {
    excludedFactors.push(
      targetOwner
        ? `owner (${ownerClosedCount} closed deals; requires 5+)`
        : 'owner (missing)'
    );
  }

  const matches: ComparableDealMatch[] = [];

  for (const d of closedPool) {
    const matchedFactors: string[] = [];
    const evaluatedFactors: string[] = [];

    if (targetPipeline && d.pipelineId) {
      evaluatedFactors.push('pipeline');
      if (d.pipelineId === targetPipeline) matchedFactors.push('pipeline');
    }

    const dealIndustry = d.companyId ? companyIndustryMap.get(d.companyId) || '' : '';
    if (targetIndustry && dealIndustry) {
      evaluatedFactors.push('industry');
      if (dealIndustry === targetIndustry) matchedFactors.push('industry');
    }

    const dealCurrency = (d.currencyCode || params.defaultCurrency || '').toUpperCase();
    if (targetCurrency && dealCurrency) {
      evaluatedFactors.push('currency');
      if (dealCurrency === targetCurrency) matchedFactors.push('currency');
    }

    const dealValueBand = getValueBand(d.value);
    if (targetValueBand && dealValueBand) {
      evaluatedFactors.push('value band');
      if (dealValueBand === targetValueBand) matchedFactors.push('value band');
    }

    const dealSource = (d.source || '').trim().toLowerCase();
    if (targetSource && dealSource) {
      evaluatedFactors.push('source');
      if (dealSource === targetSource) matchedFactors.push('source');
    }

    if (includeOwnerFactor && d.ownerId) {
      evaluatedFactors.push('owner');
      if (d.ownerId === targetOwner) matchedFactors.push('owner');
    }

    // Require at least 1 genuinely matched factor and >= 0.5 similarity across evaluated factors
    if (evaluatedFactors.length === 0 || matchedFactors.length === 0) continue;
    const ratio = matchedFactors.length / evaluatedFactors.length;
    if (ratio < 0.5) continue;

    matches.push({
      dealId: d.id,
      title: d.title || d.id,
      status: d.status as 'Won' | 'Lost',
      currencyCode: dealCurrency || params.defaultCurrency,
      value: Number.isFinite(d.value) ? d.value : 0,
      source: d.source || undefined,
      lostReason: d.lostReason || undefined,
      matchedFactors,
      evaluatedFactors,
      similarityRatio: Number(ratio.toFixed(2)),
    });
  }

  matches.sort((a, b) => b.similarityRatio - a.similarityRatio || b.matchedFactors.length - a.matchedFactors.length);

  const sampleSize = matches.length;
  const { tier, label: sampleClassification } = classifySampleSize(sampleSize);
  const wonCount = matches.filter((m) => m.status === 'Won').length;
  const lostCount = matches.filter((m) => m.status === 'Lost').length;

  const wonByCurrency = new Map<string, number[]>();
  const lostReasons = new Map<string, number>();
  for (const m of matches) {
    if (m.status === 'Won') {
      const list = wonByCurrency.get(m.currencyCode) || [];
      list.push(m.value);
      wonByCurrency.set(m.currencyCode, list);
    } else if (m.lostReason) {
      lostReasons.set(m.lostReason, (lostReasons.get(m.lostReason) || 0) + 1);
    }
  }

  const avgWonSummary =
    wonByCurrency.size > 0
      ? Array.from(wonByCurrency.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([curr, vals]) => {
            const avg = vals.reduce((acc, v) => acc + v, 0) / vals.length;
            return `${curr} ${avg.toLocaleString(undefined, { maximumFractionDigits: 0 })} (n=${vals.length})`;
          })
          .join(' · ')
      : 'No won matches in sample';

  const topLostReason = Array.from(lostReasons.entries()).sort((a, b) => b[1] - a[1])[0];

  const verifiedFacts: Array<{ label: string; value: string }> = [
    { label: 'Closed Authorized Pool', value: `${closedPool.length} deal${closedPool.length === 1 ? '' : 's'}` },
    { label: 'Comparable Matches Found', value: String(sampleSize) },
    { label: 'Sample Classification', value: sampleClassification },
  ];

  const comparativeStats: Array<{ label: string; value: string; note?: string }> =
    sampleSize === 0
      ? [
          {
            label: 'Comparison Outcome',
            value: 'No comparable historical deals',
            note: 'Missing fields were excluded rather than imputed.',
          },
        ]
      : [
          {
            label: 'Historical Split',
            value: `${wonCount} Won / ${lostCount} Lost`,
            note: 'Descriptive counts only — not a win probability.',
          },
          {
            label: 'Average Won Value (per currency)',
            value: avgWonSummary,
            note: 'Currencies are never mixed.',
          },
          {
            label: 'Most Noted Loss Reason',
            value: topLostReason ? `${topLostReason[0]} (${topLostReason[1]})` : 'Not recorded',
            note: 'Based strictly on recorded lost reasons.',
          },
        ];

  const suggestedNextActions: Array<{ id: string; label: string; detail: string }> =
    sampleSize === 0
      ? [
          {
            id: 'enrich_fields',
            label: 'Log industry, source, and deal value',
            detail: 'Completing real fields improves future historical comparisons without guessing.',
          },
        ]
      : [
          {
            id: 'log_discovery_task',
            label: 'Create discovery follow-up task',
            detail: topLostReason
              ? `Address "${topLostReason[0]}" early during discovery (requires confirmation before saving).`
              : 'Confirm scope, timeline, and decision makers with the contact (requires confirmation before saving).',
          },
        ];

  const contextLines = [
    `Target deal: ${sanitizeExternalText(params.target.title || 'New/Current Deal', 80)}`,
    `Sample: ${sampleSize} matches (${sampleClassification})`,
    `Historical split: ${wonCount} Won, ${lostCount} Lost`,
    `Won avg by currency: ${avgWonSummary}`,
    ...(topLostReason ? [`Top recorded loss reason: ${topLostReason[0]} (${topLostReason[1]})`] : []),
    ...(excludedFactors.length ? [`Excluded missing/small factors: ${excludedFactors.join(', ')}`] : []),
  ];

  return {
    sampleSize,
    sampleTier: tier,
    sampleClassification,
    wonCount,
    lostCount,
    matches: matches.slice(0, 8),
    verifiedFacts,
    comparativeStats,
    suggestedNextActions,
    excludedFactors,
    sanitizedAiContext: wrapUntrustedPromptContext(
      'historical_deal_intelligence',
      sanitizeExternalText(contextLines.join('\n'), 1800)
    ),
  };
}
