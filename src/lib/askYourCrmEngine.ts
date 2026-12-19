import { Activity, Company, Contact, CurrencyCode, Deal, Quote } from '../types/crm';
import { UserAccessContext, filterRecordsForStaffVisibility } from './rbac';
import { sanitizeExternalText, wrapUntrustedPromptContext } from './sanitization';

export type AskCrmTemplateId =
  | 'pipeline_health'
  | 'revenue_forecast'
  | 'stalled_deals'
  | 'activity_gaps'
  | 'win_loss_patterns';

export interface AskCrmTemplateMeta {
  id: AskCrmTemplateId;
  label: string;
  description: string;
  promptExample: string;
}

export const ASK_CRM_TEMPLATES: AskCrmTemplateMeta[] = [
  {
    id: 'pipeline_health',
    label: 'Pipeline Health',
    description: 'Open deal counts and stage breakdown using currency-isolated totals.',
    promptExample: 'Analyze our open pipeline health by stage and currency.',
  },
  {
    id: 'revenue_forecast',
    label: 'Revenue & Forecast',
    description: 'Won vs open value grouped separately per currency (never mixed).',
    promptExample: 'Summarize closed-won and open pipeline totals per currency.',
  },
  {
    id: 'stalled_deals',
    label: 'Stalled Deals',
    description: 'Open deals with no recorded update in 14+ days (undated deals listed separately).',
    promptExample: 'Which open deals have gone quiet for 14+ days?',
  },
  {
    id: 'activity_gaps',
    label: 'Activity Gaps',
    description: 'Open deals lacking any pending or recent logged activity.',
    promptExample: 'Find open deals missing follow-up activities.',
  },
  {
    id: 'win_loss_patterns',
    label: 'Win/Loss Patterns',
    description: 'Historical won/lost counts and recorded lost reasons.',
    promptExample: 'Show historical win/loss counts and top recorded loss reasons.',
  },
];

export interface AskCrmFactCard {
  label: string;
  value: string;
  detail?: string;
}

export interface AskCrmRecordRef {
  kind: 'deal' | 'contact' | 'company';
  id: string;
  label: string;
  subtitle?: string;
}

export interface AskCrmQueryInput {
  templateId: AskCrmTemplateId;
  deals: Deal[];
  contacts: Contact[];
  companies: Company[];
  activities: Activity[];
  quotes: Quote[];
  defaultCurrency: CurrencyCode;
  accessContext: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
  stalledDaysThreshold?: number;
  now?: Date;
}

export interface AskCrmResult {
  templateId: AskCrmTemplateId;
  title: string;
  facts: AskCrmFactCard[];
  methodology: string;
  references: AskCrmRecordRef[];
  warnings: string[];
  sanitizedSummaryForAi: string;
}

/**
 * Clean retrieval-provider boundary for future Phase 2 RAG integration.
 * Phase 1 uses strictly deterministic allowlist queries over authorized BYOS records.
 */
export interface CrmRetrievalProvider {
  readonly mode: 'structured_allowlist';
  query(input: AskCrmQueryInput): AskCrmResult;
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function safeTimestampMs(raw?: Date | string | null): number | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

function formatCurrencyGroups(
  items: Array<{ value: number; currencyCode?: string }>,
  defaultCurrency: CurrencyCode
): string {
  const map = new Map<string, number>();
  for (const item of items) {
    if (!Number.isFinite(item.value)) continue;
    const code = (item.currencyCode || defaultCurrency || 'USD').toUpperCase();
    map.set(code, (map.get(code) || 0) + item.value);
  }
  if (map.size === 0) return '0';
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([code, total]) => `${code} ${total.toLocaleString(undefined, { maximumFractionDigits: 2 })}`)
    .join(' · ');
}

function getDistinctCurrencies(
  deals: Deal[],
  defaultCurrency: CurrencyCode
): string[] {
  const set = new Set<string>();
  for (const d of deals) {
    set.add((d.currencyCode || defaultCurrency || 'USD').toUpperCase());
  }
  return Array.from(set).sort();
}

export function resolveAskCrmTemplateFromPrompt(prompt: string): AskCrmTemplateId {
  const q = prompt.trim().toLowerCase();
  if (/stall|quiet|inactive|stuck|cold|no update/.test(q)) return 'stalled_deals';
  if (/gap|missing|follow[- ]?up|no activity|uncontacted/.test(q)) return 'activity_gaps';
  if (/win|loss|lost|won|reason|pattern|outcome/.test(q)) return 'win_loss_patterns';
  if (/revenue|forecast|total|value|amount|currency/.test(q)) return 'revenue_forecast';
  return 'pipeline_health';
}

export function executeAskYourCrmAllowlistQuery(input: AskCrmQueryInput): AskCrmResult {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const thresholdDays = Math.max(1, Math.floor(input.stalledDaysThreshold ?? 14));

  // Strict RBAC pre-filtering BEFORE any metric calculation or aggregation
  const authorizedDeals = dedupeById(
    filterRecordsForStaffVisibility(input.deals, input.accessContext, input.staffVisibilityMode)
  );
  const authorizedActivities = dedupeById(
    filterRecordsForStaffVisibility(
      input.activities,
      input.accessContext,
      input.staffVisibilityMode
    )
  );
  const openDeals = authorizedDeals.filter((d) => d.status === 'Open');
  const wonDeals = authorizedDeals.filter((d) => d.status === 'Won');
  const lostDeals = authorizedDeals.filter((d) => d.status === 'Lost');
  const currencies = getDistinctCurrencies(authorizedDeals, input.defaultCurrency);
  const scopeLabel =
    input.accessContext.isCompanyStaff && input.staffVisibilityMode === 'assigned'
      ? 'Assigned/shared records only'
      : 'All authorized workspace records';
  const baseWarnings: string[] = [];
  if (currencies.length > 1) {
    baseWarnings.push(
      `Multiple currencies detected (${currencies.join(', ')}). Totals are separated per currency and never summed together.`
    );
  }

  if (input.templateId === 'revenue_forecast') {
    const facts: AskCrmFactCard[] = [
      {
        label: 'Open Pipeline Value',
        value: formatCurrencyGroups(openDeals, input.defaultCurrency),
        detail: `${openDeals.length} open deal${openDeals.length === 1 ? '' : 's'}`,
      },
      {
        label: 'Closed-Won Total',
        value: formatCurrencyGroups(wonDeals, input.defaultCurrency),
        detail: `${wonDeals.length} won deal${wonDeals.length === 1 ? '' : 's'}`,
      },
      {
        label: 'Closed-Lost Total',
        value: formatCurrencyGroups(lostDeals, input.defaultCurrency),
        detail: `${lostDeals.length} lost deal${lostDeals.length === 1 ? '' : 's'}`,
      },
      {
        label: 'Currencies Tracked',
        value: currencies.length > 0 ? currencies.join(', ') : input.defaultCurrency,
        detail: 'Strict currency isolation enforced',
      },
    ];
    const refs: AskCrmRecordRef[] = [...openDeals]
      .sort((a, b) => (b.value || 0) - (a.value || 0))
      .slice(0, 6)
      .map((d) => ({
        kind: 'deal',
        id: d.id,
        label: d.title || d.id,
        subtitle: `${(d.currencyCode || input.defaultCurrency).toUpperCase()} ${Number(d.value || 0).toLocaleString()} · ${d.stage}`,
      }));

    const methodology = `Deterministic aggregation over ${authorizedDeals.length} authorized deals (${scopeLabel}). Timezone reference: UTC ${now.toISOString().slice(0, 10)}. No synthetic probabilities or guaranteed revenue forecasts applied.`;
    const summaryLines = [
      `Template: Revenue & Forecast`,
      `Scope: ${scopeLabel} (${authorizedDeals.length} deals)`,
      `Open Pipeline: ${facts[0].value}`,
      `Closed Won: ${facts[1].value}`,
      `Closed Lost: ${facts[2].value}`,
      ...(baseWarnings.length ? [`Notes: ${baseWarnings.join(' ')}`] : []),
    ];

    return {
      templateId: input.templateId,
      title: 'Revenue & Forecast (Currency-Isolated)',
      facts,
      methodology,
      references: refs,
      warnings: baseWarnings,
      sanitizedSummaryForAi: wrapUntrustedPromptContext(
        'ask_crm_revenue_summary',
        sanitizeExternalText(summaryLines.join('\n'), 1800)
      ),
    };
  }

  if (input.templateId === 'stalled_deals') {
    const stalled: Array<{ deal: Deal; idleDays: number }> = [];
    const undated: Deal[] = [];
    for (const d of openDeals) {
      const ms = safeTimestampMs(d.updatedAt) ?? safeTimestampMs(d.createdAt);
      if (ms === null) {
        undated.push(d);
        continue;
      }
      const idleDays = Math.floor((nowMs - ms) / 86_400_000);
      if (idleDays >= thresholdDays) {
        stalled.push({ deal: d, idleDays });
      }
    }
    stalled.sort((a, b) => b.idleDays - a.idleDays);
    if (undated.length > 0) {
      baseWarnings.push(
        `${undated.length} open deal(s) lack reliable timestamps and are listed separately instead of being guessed as stalled.`
      );
    }

    const facts: AskCrmFactCard[] = [
      {
        label: `Stalled (${thresholdDays}d+)`,
        value: String(stalled.length),
        detail: `of ${openDeals.length} open deals with valid dates`,
      },
      {
        label: 'Stalled Value',
        value: formatCurrencyGroups(
          stalled.map((s) => s.deal),
          input.defaultCurrency
        ),
        detail: 'Separated by currency',
      },
      {
        label: 'Undated / Legacy Open',
        value: String(undated.length),
        detail: 'Excluded from age calculation',
      },
    ];
    const refs: AskCrmRecordRef[] = stalled.slice(0, 8).map((s) => ({
      kind: 'deal',
      id: s.deal.id,
      label: s.deal.title || s.deal.id,
      subtitle: `${s.idleDays}d since update · ${s.deal.stage}`,
    }));

    const methodology = `Checked last valid updatedAt/createdAt on ${openDeals.length} authorized open deals (${scopeLabel}) against ${thresholdDays}-day threshold as of ${now.toISOString().slice(0, 10)}.`;
    const summaryLines = [
      `Template: Stalled Deals (${thresholdDays}+ days)`,
      `Open deals checked: ${openDeals.length}`,
      `Stalled count: ${stalled.length}`,
      `Undated open deals: ${undated.length}`,
      ...stalled
        .slice(0, 5)
        .map(
          (s) =>
            `- ${sanitizeExternalText(s.deal.title, 80)} (${s.deal.stage}, ${s.idleDays}d idle)`
        ),
    ];

    return {
      templateId: input.templateId,
      title: `Stalled Deals (${thresholdDays}+ Days Quiet)`,
      facts,
      methodology,
      references: refs,
      warnings: baseWarnings,
      sanitizedSummaryForAi: wrapUntrustedPromptContext(
        'ask_crm_stalled_summary',
        sanitizeExternalText(summaryLines.join('\n'), 1800)
      ),
    };
  }

  if (input.templateId === 'activity_gaps') {
    const dealActivitySet = new Set<string>();
    for (const a of authorizedActivities) {
      if (a.dealId) dealActivitySet.add(a.dealId);
    }
    const missingActivity = openDeals.filter((d) => !dealActivitySet.has(d.id));
    const withPendingTask = new Set(
      authorizedActivities
        .filter((a) => a.dealId && a.status !== 'Completed')
        .map((a) => a.dealId)
    );
    const noOpenNextStep = openDeals.filter((d) => !withPendingTask.has(d.id));

    const facts: AskCrmFactCard[] = [
      {
        label: 'No Logged Activity Ever',
        value: String(missingActivity.length),
        detail: `of ${openDeals.length} open deals`,
      },
      {
        label: 'No Open Next Step',
        value: String(noOpenNextStep.length),
        detail: 'Deals with no pending task/call/meeting',
      },
      {
        label: 'Activities Checked',
        value: String(authorizedActivities.length),
        detail: scopeLabel,
      },
    ];
    const refs: AskCrmRecordRef[] = missingActivity.slice(0, 8).map((d) => ({
      kind: 'deal',
      id: d.id,
      label: d.title || d.id,
      subtitle: `${d.stage} · ${d.companyName || 'No company'}`,
    }));

    const methodology = `Cross-referenced ${openDeals.length} authorized open deals against ${authorizedActivities.length} authorized activities (${scopeLabel}).`;
    const summaryLines = [
      `Template: Activity Gaps`,
      `Open deals with zero logged activities: ${missingActivity.length}`,
      `Open deals with zero pending next steps: ${noOpenNextStep.length}`,
      ...missingActivity
        .slice(0, 5)
        .map((d) => `- ${sanitizeExternalText(d.title, 80)} (${d.stage})`),
    ];

    return {
      templateId: input.templateId,
      title: 'Activity Gaps Across Open Deals',
      facts,
      methodology,
      references: refs,
      warnings: baseWarnings,
      sanitizedSummaryForAi: wrapUntrustedPromptContext(
        'ask_crm_activity_gaps',
        sanitizeExternalText(summaryLines.join('\n'), 1800)
      ),
    };
  }

  if (input.templateId === 'win_loss_patterns') {
    const closedTotal = wonDeals.length + lostDeals.length;
    const lostReasons = new Map<string, number>();
    let missingReasons = 0;
    for (const d of lostDeals) {
      const reason = (d.lostReason || '').trim();
      if (!reason) {
        missingReasons += 1;
      } else {
        lostReasons.set(reason, (lostReasons.get(reason) || 0) + 1);
      }
    }
    const topReasons = Array.from(lostReasons.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([r, c]) => `${r} (${c})`)
      .join(', ');

    if (closedTotal > 0 && closedTotal < 5) {
      baseWarnings.push(
        `Small closed sample (${closedTotal} deal${closedTotal === 1 ? '' : 's'}). Treat patterns as indicative observations, not predictive metrics.`
      );
    }

    const facts: AskCrmFactCard[] = [
      {
        label: 'Closed Won',
        value: String(wonDeals.length),
        detail: formatCurrencyGroups(wonDeals, input.defaultCurrency),
      },
      {
        label: 'Closed Lost',
        value: String(lostDeals.length),
        detail: formatCurrencyGroups(lostDeals, input.defaultCurrency),
      },
      {
        label: 'Recorded Loss Reasons',
        value: topReasons || 'None recorded',
        detail: missingReasons > 0 ? `${missingReasons} lost deal(s) missing reason` : undefined,
      },
    ];
    const refs: AskCrmRecordRef[] = [...wonDeals, ...lostDeals].slice(0, 8).map((d) => ({
      kind: 'deal',
      id: d.id,
      label: d.title || d.id,
      subtitle: `${d.status}${d.lostReason ? ` · ${d.lostReason}` : ''}`,
    }));

    const methodology = `Evaluated ${closedTotal} closed authorized deals (${wonDeals.length} won, ${lostDeals.length} lost; ${scopeLabel}). Missing lost reasons are counted explicitly rather than inferred.`;
    const summaryLines = [
      `Template: Win/Loss Patterns`,
      `Closed Won: ${wonDeals.length}, Closed Lost: ${lostDeals.length}`,
      `Top Recorded Loss Reasons: ${topReasons || 'None recorded'}`,
      `Lost Deals Missing Reason: ${missingReasons}`,
    ];

    return {
      templateId: input.templateId,
      title: 'Historical Win / Loss Patterns',
      facts,
      methodology,
      references: refs,
      warnings: baseWarnings,
      sanitizedSummaryForAi: wrapUntrustedPromptContext(
        'ask_crm_win_loss',
        sanitizeExternalText(summaryLines.join('\n'), 1800)
      ),
    };
  }

  // Default: pipeline_health
  const stageCounts = new Map<string, number>();
  for (const d of openDeals) {
    const st = d.stage || 'Unstaged';
    stageCounts.set(st, (stageCounts.get(st) || 0) + 1);
  }
  const stageBreakdown = Array.from(stageCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([s, c]) => `${s}: ${c}`)
    .join(' · ');

  const facts: AskCrmFactCard[] = [
    {
      label: 'Open Deals',
      value: String(openDeals.length),
      detail: `${authorizedDeals.length} total authorized deals`,
    },
    {
      label: 'Open Value (by currency)',
      value: formatCurrencyGroups(openDeals, input.defaultCurrency),
    },
    {
      label: 'Stage Distribution',
      value: stageBreakdown || 'No open deals',
    },
    {
      label: 'Won / Lost Count',
      value: `${wonDeals.length} Won / ${lostDeals.length} Lost`,
    },
  ];
  const refs: AskCrmRecordRef[] = openDeals.slice(0, 8).map((d) => ({
    kind: 'deal',
    id: d.id,
    label: d.title || d.id,
    subtitle: `${d.stage} · ${(d.currencyCode || input.defaultCurrency).toUpperCase()} ${Number(d.value || 0).toLocaleString()}`,
  }));

  const methodology = `Deterministic allowlist snapshot over ${authorizedDeals.length} authorized deals (${scopeLabel}). Checked as of ${now.toISOString().slice(0, 10)}.`;
  const summaryLines = [
    `Template: Pipeline Health`,
    `Open Deals: ${openDeals.length}, Won: ${wonDeals.length}, Lost: ${lostDeals.length}`,
    `Open Value: ${facts[1].value}`,
    `Stage Breakdown: ${stageBreakdown || 'No open deals'}`,
  ];

  return {
    templateId: 'pipeline_health',
    title: 'Pipeline Health Snapshot',
    facts,
    methodology,
    references: refs,
    warnings: baseWarnings,
    sanitizedSummaryForAi: wrapUntrustedPromptContext(
      'ask_crm_pipeline_health',
      sanitizeExternalText(summaryLines.join('\n'), 1800)
    ),
  };
}

export const defaultStructuredRetrievalProvider: CrmRetrievalProvider = {
  mode: 'structured_allowlist',
  query: executeAskYourCrmAllowlistQuery,
};
