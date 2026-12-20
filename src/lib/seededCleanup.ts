import { CrmFileLink } from '../types/crm';

export const SEEDED_CRM_SUBCOLLECTIONS = [
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'automations',
  'bookingLinks',
  'teamMembers',
] as const;

export type SeededCrmSubcollection = (typeof SEEDED_CRM_SUBCOLLECTIONS)[number];

export const SEEDED_IDS_BY_COLLECTION: Record<SeededCrmSubcollection, ReadonlySet<string>> = {
  companies: new Set([
    'cmp_northstar_roasters',
    'cmp_bluebell_dental',
    'cmp_vanguard_freight',
    'cmp_loom_timber',
    'cmp_clearwater_advisory',
    'cmp_1',
    'cmp_2',
    'cmp_3',
    'cmp_4',
    'cmp_5',
    'comp_1',
    'comp_2',
    'comp_3',
    'comp_4',
    'comp_5',
  ]),
  contacts: new Set([
    'cnt_maya_lin',
    'cnt_daniel_ortiz',
    'cnt_rachel_kovacs',
    'cnt_owen_brennan',
    'cnt_priya_nair',
    'cnt_sam_alvarez',
    'cnt_hannah_kim',
    'cnt_lucas_meyer',
    'cnt_1',
    'cnt_2',
    'cnt_3',
    'cnt_4',
    'cnt_5',
    'cnt_6',
    'cnt_7',
    'cnt_8',
  ]),
  deals: new Set([
    'deal_vanguard_rollout',
    'deal_bluebell_intake',
    'deal_clearwater_retainer',
    'deal_loom_expansion',
    'deal_northstar_onboarding',
    'deal_northstar_annual',
    'deal_loom_initial',
    'deal_legacy_pilot',
    'deal_1',
    'deal_2',
    'deal_3',
    'deal_4',
    'deal_5',
    'deal_6',
    'deal_7',
    'deal_8',
  ]),
  activities: new Set([
    'act_vanguard_pricing_call',
    'act_bluebell_followup',
    'act_clearwater_demo',
    'act_hannah_welcome',
    'act_northstar_renewal_note',
    'act_vanguard_security_email',
    'act_bluebell_discovery_call',
    'act_1',
    'act_2',
    'act_3',
    'act_4',
    'act_5',
    'act_6',
    'act_7',
  ]),
  campaigns: new Set([
    'camp_intro_template',
    'camp_whatsapp_nudge',
    'camp_sms_appointment',
    'camp_proposal_nudge',
    'camp_website_lead_form',
  ]),
  quotes: new Set([
    'qt_bluebell_proposal',
    'qt_vanguard_draft',
    'inv_northstar_paid',
    'inv_loom_overdue',
  ]),
  automations: new Set([
    'auto_proposal_followup',
    'auto_inbound_score',
    'auto_quote_paid_kickoff',
  ]),
  bookingLinks: new Set([
    'book_discovery_15',
    'book_proposal_30',
  ]),
  teamMembers: new Set([
    'tm_owner',
    'tm_claire_reed',
    'tm_marcus_cole',
  ]),
};

const SEEDED_COMPANY_NAMES = new Set([
  'northstar roasters co.',
  'bluebell dental studio',
  'vanguard freight & logistics',
  'loom & timber architecture',
  'clearwater advisory group',
]);

const SEEDED_CONTACT_EMAILS = new Set([
  'maya@northstarroasters.com',
  'd.ortiz@bluebelldental.com',
  'rachel@vanguardfreight.io',
  'owen@loomtimber.com',
  'priya@clearwateradvisory.co',
  'sam@northstarroasters.com',
  'hannah@bluebelldental.com',
  'lucas@clearwateradvisory.co',
]);

const SEEDED_DEAL_TITLES = new Set([
  'vanguard fleet crm rollout',
  'bluebell patient intake integration',
  'clearwater partner portal setup',
  'loom & timber multi-studio expansion',
  'northstar wholesale onboarding',
  'northstar annual brand & web retainer',
  'loom & timber initial design build',
  'legacy advisory pilot (archived)',
]);

const SEEDED_ACTIVITY_SUBJECTS = new Set([
  'review fleet rollout pricing tier with rachel',
  'send security questionnaire answers to bluebell',
  'portal discovery call & api walkthrough',
  'confirm kickoff date for new clinic website',
  'internal handoff notes — northstar',
  'sent soc-2 summary & enterprise quote options',
  'discovery call: 3-location patient intake goals',
]);

const SEEDED_CAMPAIGN_NAMES = new Set([
  'warm discovery follow-up',
  'whatsapp proposal check-in',
  'sms appointment confirmation',
  'proposal nudge after 3 days',
  'website consultation request form',
]);

const SEEDED_QUOTE_NUMBERS = new Set([
  'qt-1042',
  'qt-1043',
  'inv-1039',
  'inv-1034',
]);

const SEEDED_AUTOMATION_NAMES = new Set([
  'create 48h follow-up task when deal enters proposal',
  'boost lead score (+15) on inbound web form',
  'auto-create invoice draft when quote is marked paid',
]);

const SEEDED_BOOKING_SLUGS = new Set([
  'discovery-call-15',
  'proposal-walkthrough-30',
]);

const SEEDED_TEAM_EMAILS = new Set([
  'owner@veylo-crm.local',
  'claire@veylo-workspace.local',
  'marcus@veylo-workspace.local',
  'owner@kestrel-crm.local',
  'claire@kestrel-crm.local',
  'marcus@kestrel-crm.local',
  'claire@kestrel-workspace.local',
  'marcus@kestrel-workspace.local',
]);

const DEMO_VAULT_FILE_IDS = new Set([
  'vf_msa',
  'vf_quote_pdf',
  'vf_security_checklist',
  'vf_onboarding_deck',
]);

export function isDemoVaultFileLink(link: Partial<CrmFileLink> | null | undefined): boolean {
  if (!link || typeof link !== 'object') return false;
  if (link.provider === 'demo-vault') return true;
  if (typeof link.id === 'string' && DEMO_VAULT_FILE_IDS.has(link.id)) return true;
  if (typeof link.externalId === 'string' && link.externalId.startsWith('demo-vault:')) return true;
  return false;
}

export function isSeededRecord(
  collection: SeededCrmSubcollection,
  docId: string,
  data: object | null | undefined
): boolean {
  const id = String(docId || '').trim();
  if (SEEDED_IDS_BY_COLLECTION[collection].has(id)) {
    return true;
  }
  if (!data || typeof data !== 'object') {
    return false;
  }
  const record = data as Record<string, unknown>;
  if (record.seeded === true || record.isDemo === true) {
    return true;
  }
  if (record.ownerId === 'local') {
    return true;
  }

  switch (collection) {
    case 'companies': {
      const name = String(record.name || '').trim().toLowerCase();
      return SEEDED_COMPANY_NAMES.has(name);
    }
    case 'contacts': {
      const email = String(record.email || '').trim().toLowerCase();
      return SEEDED_CONTACT_EMAILS.has(email);
    }
    case 'deals': {
      const title = String(record.title || '').trim().toLowerCase();
      return SEEDED_DEAL_TITLES.has(title);
    }
    case 'activities': {
      const subject = String(record.subject || '').trim().toLowerCase();
      return SEEDED_ACTIVITY_SUBJECTS.has(subject);
    }
    case 'campaigns': {
      const name = String(record.name || '').trim().toLowerCase();
      return SEEDED_CAMPAIGN_NAMES.has(name);
    }
    case 'quotes': {
      const num = String(record.number || '').trim().toLowerCase();
      return SEEDED_QUOTE_NUMBERS.has(num);
    }
    case 'automations': {
      const name = String(record.name || '').trim().toLowerCase();
      return SEEDED_AUTOMATION_NAMES.has(name);
    }
    case 'bookingLinks': {
      const slug = String(record.slug || '').trim().toLowerCase();
      return SEEDED_BOOKING_SLUGS.has(slug);
    }
    case 'teamMembers': {
      const email = String(record.email || '').trim().toLowerCase();
      if (SEEDED_TEAM_EMAILS.has(email)) return true;
      const name = String(record.name || '').trim().toLowerCase();
      const role = String(record.role || '').trim().toLowerCase();
      if (
        (id === 'tm_owner' || role === 'owner / admin') &&
        (name === 'workspace owner' || id.startsWith('tm_'))
      ) {
        return true;
      }
      return false;
    }
  }
}

export interface PurgeSeededSummary {
  workspaceId: string;
  deletedByCollection: Record<SeededCrmSubcollection, number>;
  removedFileLinksCount: number;
  totalDeleted: number;
  workspaceSeededCleared: boolean;
}

export function createEmptyPurgeSummary(workspaceId: string): PurgeSeededSummary {
  return {
    workspaceId,
    deletedByCollection: {
      companies: 0,
      contacts: 0,
      deals: 0,
      activities: 0,
      campaigns: 0,
      quotes: 0,
      automations: 0,
      bookingLinks: 0,
      teamMembers: 0,
    },
    removedFileLinksCount: 0,
    totalDeleted: 0,
    workspaceSeededCleared: false,
  };
}
