import type {
  Activity,
  Company,
  Contact,
  Deal,
  LeadScoreBreakdown,
  LeadScoreClassification,
  OutreachCampaignRunRecord,
} from '../types/crm';

export const LEAD_SCORE_ENGINE_VERSION = 1;

export interface LeadScoreConfig {
  /** Days considered ultra-recent (full freshness credit). */
  freshWindowDays: number;
  /** Days after which inactivity decay begins. */
  decayStartDays: number;
  /** Days considered cold/stale for stronger decay. */
  staleAfterDays: number;
}

export const DEFAULT_LEAD_SCORE_CONFIG: LeadScoreConfig = {
  freshWindowDays: 7,
  decayStartDays: 30,
  staleAfterDays: 60,
};

export interface LeadScoreCalculationInput {
  contact: Contact;
  companies?: Company[];
  deals?: Deal[];
  activities?: Activity[];
  outreachRuns?: OutreachCampaignRunRecord[];
  /** Explicit ISO date or epoch ms for deterministic reproducible calculation. */
  now?: string | number | Date;
  config?: Partial<LeadScoreConfig>;
}

const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PLACEHOLDER_EMAILS = new Set([
  'contact@example.com',
  'lead@example.com',
  'unknown@example.com',
  'test@example.com',
  'noreply@example.com',
]);

function isRealEmail(raw?: string): boolean {
  const clean = (raw || '').trim().toLowerCase();
  if (!clean || PLACEHOLDER_EMAILS.has(clean)) return false;
  return VALID_EMAIL_RE.test(clean);
}

function isRealPhone(raw?: string): boolean {
  const clean = (raw || '').trim();
  if (!clean) return false;
  const digits = clean.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  // Ignore obvious repeated dummy digits like 0000000 or 1111111
  if (/^(\d)\1{6,}$/.test(digits)) return false;
  return true;
}

function toEpochMs(value?: string | number | Date | null): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const str = String(value).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const ms = Date.parse(`${str}T12:00:00.000Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : null;
}

function hasCustomerResponseCue(activity: Activity): boolean {
  const text = `${activity.outcome || ''} ${activity.subject || ''} ${activity.body || ''}`.toLowerCase();
  return /\b(replied|responded|interested|confirmed|approved|requested demo|requested proposal|booked|wants call|agreed|positive)\b/.test(
    text
  );
}

function hasQualificationIntentCue(contact: Contact): boolean {
  const tagText = (contact.tags || []).join(' ').toLowerCase();
  const noteText = (contact.notes || '').toLowerCase();
  const combined = `${tagText} ${noteText}`;
  return /\b(decision maker|decision-maker|budget|timeline|urgent|buying|ready|demo|proposal|evaluation|qualified|rfp|vip|priority|enterprise)\b/.test(
    combined
  );
}

export function classifyLeadScore(totalScore: number): Exclude<LeadScoreClassification, 'Not enough data' | 'Legacy Manual'> {
  if (totalScore >= 80) return 'Hot';
  if (totalScore >= 60) return 'Warm';
  if (totalScore >= 40) return 'Moderate';
  return 'Cold';
}

/**
 * Pure deterministic Lead Scoring Engine (0–100 across 5 weighted categories):
 * - Contact completeness (15)
 * - Engagement (30)
 * - Sales qualification (25)
 * - Deal progression (20)
 * - Activity freshness (10)
 *
 * Strictly zero AI calls, zero external lookups, and deterministic for identical inputs + reference timestamp.
 */
export function calculateLeadScore(input: LeadScoreCalculationInput): LeadScoreBreakdown {
  const { contact, companies = [], deals = [], activities = [], outreachRuns = [] } = input;
  const cfg: LeadScoreConfig = { ...DEFAULT_LEAD_SCORE_CONFIG, ...(input.config || {}) };
  const nowMs = toEpochMs(input.now) ?? Date.now();
  const evaluatedAtIso = new Date(nowMs).toISOString();

  const positiveFactors: string[] = [];
  const missingInfo: string[] = [];
  const negativeFactors: string[] = [];

  // -------------------------------------------------------------------------
  // 1. Contact Completeness (max 15)
  // -------------------------------------------------------------------------
  let completenessScore = 0;
  const validEmail = isRealEmail(contact.email);
  const validPhone = isRealPhone(contact.phone);
  const linkedCompany = companies.find(
    (co) => !co.deletedAt && ((contact.companyId && co.id === contact.companyId) || (contact.companyName && co.name.trim().toLowerCase() === contact.companyName.trim().toLowerCase()))
  );
  const hasCompany = Boolean(
    linkedCompany || (contact.companyName || '').trim().length >= 2
  );
  const hasJobTitle = (contact.jobTitle || '').trim().length >= 2;

  if (validEmail) {
    completenessScore += 4;
    positiveFactors.push('Valid email address on file (+4)');
  } else {
    missingInfo.push('Missing or placeholder email address');
  }

  if (validPhone) {
    completenessScore += 4;
    positiveFactors.push('Valid phone number on file (+4)');
  } else {
    missingInfo.push('Missing phone number');
  }

  if (hasCompany) {
    completenessScore += 4;
    positiveFactors.push(
      linkedCompany?.name
        ? `Company profile linked (${linkedCompany.name}) (+4)`
        : `Company name recorded (${contact.companyName.trim()}) (+4)`
    );
  } else {
    missingInfo.push('No linked company information');
  }

  if (hasJobTitle) {
    completenessScore += 3;
    positiveFactors.push(`Job title specified (${contact.jobTitle.trim()}) (+3)`);
  } else {
    missingInfo.push('Job title not recorded');
  }

  completenessScore = Math.min(15, completenessScore);

  // -------------------------------------------------------------------------
  // 2. Engagement (max 30) — deduplicated, real, non-cancelled CRM interactions
  // -------------------------------------------------------------------------
  const isCompletedActivity = (a: Activity): boolean => {
    const st = String(a.status || '');
    return st === 'Completed' || st === 'Done';
  };
  const isCancelledOrFailedActivity = (a: Activity): boolean => {
    const st = String(a.status || '');
    return st === 'Cancelled' || st === 'Failed';
  };

  const contactActivities = activities.filter(
    (a) =>
      !a.deletedAt &&
      !isCancelledOrFailedActivity(a) &&
      a.contactId === contact.id
  );

  // Deduplicate by ID and normalized day+type+subject fingerprint so retries/imports don't double-score
  const seenActivityKeys = new Set<string>();
  const uniqueActivities: Activity[] = [];
  for (const act of contactActivities) {
    const dayKey = (act.dueDate || '').slice(0, 10) || String(toEpochMs(act.updatedAt) ?? toEpochMs(act.createdAt) ?? '');
    const fp = `${act.type}|${(act.subject || '').trim().toLowerCase()}|${dayKey}`;
    if (seenActivityKeys.has(act.id) || seenActivityKeys.has(fp)) continue;
    seenActivityKeys.add(act.id);
    seenActivityKeys.add(fp);
    uniqueActivities.push(act);
  }

  const completedMeetings = uniqueActivities.filter(
    (a) => isCompletedActivity(a) && a.type === 'Meeting'
  );
  const completedCalls = uniqueActivities.filter(
    (a) => isCompletedActivity(a) && a.type === 'Call'
  );
  const completedOtherInteractions = uniqueActivities.filter(
    (a) =>
      isCompletedActivity(a) &&
      (a.type === 'Email' || a.type === 'WhatsApp' || a.type === 'Task' || a.type === 'SMS' || a.type === 'Note')
  );
  const customerReplies = uniqueActivities.filter(
    (a) => isCompletedActivity(a) && hasCustomerResponseCue(a)
  );

  // Sent emails recorded via persistent outreach runs (ignore failed/skipped/cancelled/delivery_unknown)
  const sentEmailRunKeys = new Set<string>();
  for (const run of outreachRuns) {
    for (const rec of run.recipientResults || []) {
      if (
        rec.contactId === contact.id &&
        rec.status === 'sent' &&
        !sentEmailRunKeys.has(`${run.id}:${rec.contactId}`)
      ) {
        sentEmailRunKeys.add(`${run.id}:${rec.contactId}`);
      }
    }
  }

  let engagementScore = 0;
  const meetingPoints = Math.min(12, completedMeetings.length * 6);
  const callPoints = Math.min(8, completedCalls.length * 4);
  const replyPoints = Math.min(8, customerReplies.length * 4);
  const recordedEmailAndTouchPoints = Math.min(
    8,
    (completedOtherInteractions.length + sentEmailRunKeys.size) * 2
  );

  engagementScore = Math.min(
    30,
    meetingPoints + callPoints + replyPoints + recordedEmailAndTouchPoints
  );

  if (completedMeetings.length > 0) {
    positiveFactors.push(
      `${completedMeetings.length} completed meeting${completedMeetings.length === 1 ? '' : 's'} (+${meetingPoints})`
    );
  }
  if (completedCalls.length > 0) {
    positiveFactors.push(
      `${completedCalls.length} completed call${completedCalls.length === 1 ? '' : 's'} (+${callPoints})`
    );
  }
  if (customerReplies.length > 0) {
    positiveFactors.push(
      `${customerReplies.length} recorded customer response${customerReplies.length === 1 ? '' : 's'} (+${replyPoints})`
    );
  }
  if (completedOtherInteractions.length + sentEmailRunKeys.size > 0) {
    const count = completedOtherInteractions.length + sentEmailRunKeys.size;
    positiveFactors.push(
      `${count} recorded email/follow-up interaction${count === 1 ? '' : 's'} (+${recordedEmailAndTouchPoints})`
    );
  }
  if (engagementScore === 0) {
    missingInfo.push('No completed meetings, calls, or recorded responses yet');
  }

  // -------------------------------------------------------------------------
  // 3. Sales Qualification (max 25)
  // -------------------------------------------------------------------------
  let qualificationScore = 0;

  const lifecyclePoints: Record<Contact['lifecycleStage'], number> = {
    Customer: 9,
    Opportunity: 9,
    SQL: 8,
    MQL: 5,
    Lead: 3,
    Subscriber: 0,
  };
  const stagePts = lifecyclePoints[contact.lifecycleStage] ?? 0;
  qualificationScore += stagePts;
  if (stagePts > 0) {
    positiveFactors.push(`Lifecycle stage ${contact.lifecycleStage} (+${stagePts})`);
  }

  const leadStatusPoints: Record<Contact['leadStatus'], number> = {
    Qualified: 8,
    Connected: 5,
    Attempted: 2,
    New: 1,
    Unqualified: 0,
  };
  const statusPts = leadStatusPoints[contact.leadStatus] ?? 0;
  qualificationScore += statusPts;
  if (statusPts >= 5) {
    positiveFactors.push(`Lead status ${contact.leadStatus} (+${statusPts})`);
  } else if (contact.leadStatus === 'Unqualified') {
    negativeFactors.push('Lead marked Unqualified (-8 penalty applied)');
  }

  const sourcePoints: Record<Contact['source'], number> = {
    Referral: 4,
    Partner: 4,
    'Inbound Form': 4,
    Event: 3,
    'Organic Search': 2,
    Outbound: 2,
    Social: 2,
  };
  const srcPts = sourcePoints[contact.source] ?? 0;
  qualificationScore += srcPts;

  const intentSignal = hasQualificationIntentCue(contact);
  if (intentSignal) {
    qualificationScore += 4;
    positiveFactors.push('Explicit buying intent / qualification criteria noted (+4)');
  } else if (contact.leadStatus !== 'Qualified') {
    missingInfo.push('No explicit qualification notes or buying-intent signal recorded');
  }

  qualificationScore = Math.min(25, qualificationScore);

  // -------------------------------------------------------------------------
  // 4. Deal Progression (max 20)
  // -------------------------------------------------------------------------
  const associatedDeals = deals.filter(
    (d) => !d.deletedAt && d.contactId === contact.id
  );
  const wonDeals = associatedDeals.filter((d) => d.status === 'Won');
  const openDeals = associatedDeals.filter((d) => d.status === 'Open');
  const lostOnly = associatedDeals.length > 0 && wonDeals.length === 0 && openDeals.length === 0;

  let dealScore = 0;
  if (wonDeals.length > 0) {
    dealScore = 20;
    positiveFactors.push(`Closed Won deal linked (${wonDeals.length}) (+20)`);
  } else if (openDeals.length > 0) {
    let bestStageScore = 0;
    let maxVal = 0;
    for (const d of openDeals) {
      const prob = Number(d.probability) || 0;
      const stageLower = (d.stage || '').toLowerCase();
      let stageVal = 6;
      if (stageLower.includes('negotiation') || prob >= 75) stageVal = 15;
      else if (stageLower.includes('proposal') || prob >= 55) stageVal = 12;
      else if (stageLower.includes('qualified') || prob >= 30) stageVal = 9;
      if (stageVal > bestStageScore) bestStageScore = stageVal;
      if ((Number(d.value) || 0) > maxVal) maxVal = Number(d.value) || 0;
    }
    const valueBonus = maxVal >= 10000 ? 5 : maxVal > 0 ? 3 : 0;
    dealScore = Math.min(20, bestStageScore + valueBonus);
    positiveFactors.push(
      `Active deal in pipeline (${openDeals.length} deal${openDeals.length === 1 ? '' : 's'}) (+${dealScore})`
    );
  } else if (lostOnly) {
    negativeFactors.push('Associated deal(s) marked Closed Lost (+0)');
  } else {
    missingInfo.push('No associated sales deal yet');
  }

  // -------------------------------------------------------------------------
  // 5. Activity Freshness (max 10) + Overdue / Inactivity Decay
  // -------------------------------------------------------------------------
  const interactionTimestamps: number[] = [];
  for (const act of uniqueActivities) {
    if (isCompletedActivity(act)) {
      const ts = toEpochMs(act.updatedAt) ?? toEpochMs(act.dueDate) ?? toEpochMs(act.createdAt);
      if (ts !== null) interactionTimestamps.push(ts);
    }
  }
  for (const run of outreachRuns) {
    for (const rec of run.recipientResults || []) {
      if (rec.contactId === contact.id && rec.status === 'sent') {
        const ts = toEpochMs(rec.sentAt || rec.deliveredAt || run.executedAt || run.runAt);
        if (ts !== null) interactionTimestamps.push(ts);
      }
    }
  }
  // Only count lastContactedAt when at least one real interaction exists or lastContactedAt differs cleanly from brand-new uncontacted default
  const lastContactMs = toEpochMs(contact.lastContactedAt);
  if (lastContactMs !== null && (uniqueActivities.length > 0 || sentEmailRunKeys.size > 0 || contact.leadStatus !== 'New')) {
    interactionTimestamps.push(lastContactMs);
  }

  const latestTouchMs =
    interactionTimestamps.length > 0 ? Math.max(...interactionTimestamps) : null;

  let freshnessScore = 0;
  let decayPenalty = 0;

  if (latestTouchMs !== null) {
    const daysSince = Math.max(0, (nowMs - latestTouchMs) / 86_400_000);
    if (daysSince <= cfg.freshWindowDays) {
      freshnessScore = 10;
      positiveFactors.push('Recent interaction within 7 days (+10)');
    } else if (daysSince <= 14) {
      freshnessScore = 7;
      positiveFactors.push('Interaction within 14 days (+7)');
    } else if (daysSince <= cfg.decayStartDays) {
      freshnessScore = 4;
    } else if (daysSince <= cfg.staleAfterDays) {
      freshnessScore = 1;
      decayPenalty += 5;
      negativeFactors.push(`No interaction for ${Math.floor(daysSince)} days (-5 inactivity decay)`);
    } else {
      freshnessScore = 0;
      decayPenalty += 10;
      negativeFactors.push(`Inactive for ${Math.floor(daysSince)} days (-10 inactivity decay)`);
    }
  } else {
    missingInfo.push('No recent interaction timestamp recorded');
  }

  // Overdue follow-ups deduction
  const todayMidnightMs = new Date(
    new Date(nowMs).toISOString().slice(0, 10) + 'T00:00:00.000Z'
  ).getTime();
  const overdueTasks = uniqueActivities.filter((a) => {
    if (a.status !== 'Open') return false;
    const dueMs = toEpochMs(a.dueDate);
    return dueMs !== null && dueMs < todayMidnightMs;
  });
  if (overdueTasks.length > 0) {
    const overduePenalty = Math.min(8, overdueTasks.length * 4);
    freshnessScore = Math.max(0, freshnessScore - Math.min(4, overdueTasks.length * 2));
    decayPenalty += overduePenalty;
    negativeFactors.push(
      `${overdueTasks.length} overdue follow-up${overdueTasks.length === 1 ? '' : 's'} (-${overduePenalty})`
    );
  }

  if (contact.emailOptOut) {
    decayPenalty += 6;
    negativeFactors.push('Contact opted out of email outreach (-6)');
  }

  if (contact.leadStatus === 'Unqualified') {
    decayPenalty += 8;
  }

  const rawTotal =
    completenessScore +
    engagementScore +
    qualificationScore +
    dealScore +
    freshnessScore -
    decayPenalty;
  const totalScore = Math.max(0, Math.min(100, Math.round(rawTotal)));

  // Insufficient data rule: prevent presenting hollow records as meaningfully scored
  const hasMinimalContactSignal = validEmail || validPhone;
  const hasBehavioralOrSalesSignal =
    engagementScore > 0 || dealScore > 0 || uniqueActivities.length > 0 || intentSignal;
  const isInsufficientData =
    !hasMinimalContactSignal && !hasBehavioralOrSalesSignal && associatedDeals.length === 0;

  return {
    version: LEAD_SCORE_ENGINE_VERSION,
    mode: isInsufficientData ? 'insufficient_data' : 'calculated',
    totalScore,
    classification: isInsufficientData
      ? 'Not enough data'
      : classifyLeadScore(totalScore),
    categories: {
      contactCompleteness: {
        score: completenessScore,
        max: 15,
        summary: `${completenessScore}/15`,
      },
      engagement: {
        score: engagementScore,
        max: 30,
        summary: `${engagementScore}/30`,
      },
      salesQualification: {
        score: qualificationScore,
        max: 25,
        summary: `${qualificationScore}/25`,
      },
      dealProgression: {
        score: dealScore,
        max: 20,
        summary: `${dealScore}/20`,
      },
      activityFreshness: {
        score: freshnessScore,
        max: 10,
        summary: `${freshnessScore}/10`,
      },
    },
    positiveFactors,
    missingInfo,
    negativeFactors,
    evaluatedAtIso,
  };
}

/**
 * Resolves display metadata for any Contact:
 * - Pre-upgrade records without `leadScoreBreakdown` stay `Legacy Manual` preserving historical `leadScore` until touched/recalculated.
 * - Calculated / Insufficient Data records return their structured breakdown cleanly.
 */
export function resolveContactLeadScoreDisplay(contact: Contact): LeadScoreBreakdown {
  if (contact.leadScoreBreakdown) {
    return contact.leadScoreBreakdown;
  }
  const legacyVal = Math.max(0, Math.min(100, Math.round(Number(contact.leadScore) || 0)));
  return {
    version: 0,
    mode: 'legacy_manual',
    totalScore: legacyVal,
    classification: 'Legacy Manual',
    categories: {
      contactCompleteness: { score: 0, max: 15, summary: '—/15' },
      engagement: { score: 0, max: 30, summary: '—/30' },
      salesQualification: { score: 0, max: 25, summary: '—/25' },
      dealProgression: { score: 0, max: 20, summary: '—/20' },
      activityFreshness: { score: 0, max: 10, summary: '—/10' },
    },
    positiveFactors: [],
    missingInfo: ['Recorded prior to deterministic scoring engine'],
    negativeFactors: [],
    evaluatedAtIso:
      contact.updatedAt instanceof Date
        ? contact.updatedAt.toISOString()
        : new Date().toISOString(),
    legacyManualScore: legacyVal,
  };
}

/**
 * Pure batch helper to recalculate scores strictly for specific affected contact IDs.
 * Untouched historical contacts are left untouched (preserving Legacy Manual until changed).
 */
export function applyDeterministicLeadScores(params: {
  targetContactIds: string[];
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  outreachRuns?: OutreachCampaignRunRecord[];
  now?: string | number | Date;
}): Contact[] {
  const idSet = new Set(params.targetContactIds.filter(Boolean));
  if (idSet.size === 0) return params.contacts;

  return params.contacts.map((c) => {
    if (!idSet.has(c.id)) return c;
    const breakdown = calculateLeadScore({
      contact: c,
      companies: params.companies,
      deals: params.deals,
      activities: params.activities,
      outreachRuns: params.outreachRuns,
      now: params.now,
    });
    return {
      ...c,
      leadScore: breakdown.totalScore,
      leadScoreBreakdown: breakdown,
    };
  });
}
