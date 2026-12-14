import type { BookingProvider, LeadFormConfig } from '../types/crm';
import { createDefaultLeadFormConfig } from './formConfig';
import { offsetDaysISO, todayISO } from '../utils/formatters';

export interface SeedBundle {
  companies: Array<{
    id: string;
    name: string;
    domain: string;
    industry: string;
    size: '1-10' | '11-50' | '51-200' | '201-500' | '500+';
    annualRevenue: number;
    phone: string;
    city: string;
    country: string;
    accountType: 'Prospect' | 'Customer' | 'Partner' | 'Former';
    notes: string;
  }>;
  contacts: Array<{
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    jobTitle: string;
    companyId: string;
    companyName: string;
    lifecycleStage: 'Subscriber' | 'Lead' | 'MQL' | 'SQL' | 'Opportunity' | 'Customer';
    leadStatus: 'New' | 'Attempted' | 'Connected' | 'Qualified' | 'Unqualified';
    leadScore: number;
    source: 'Inbound Form' | 'Referral' | 'Outbound' | 'Organic Search' | 'Social' | 'Partner' | 'Event';
    tags: string[];
    notes: string;
    lastContactedAt: string;
  }>;
  deals: Array<{
    id: string;
    pipelineId: string;
    title: string;
    companyId: string;
    companyName: string;
    contactId: string;
    contactName: string;
    value: number;
    stage: string;
    probability: number;
    status: 'Open' | 'Won' | 'Lost';
    priority: 'Low' | 'Medium' | 'High';
    expectedCloseDate: string;
    source: 'Inbound Form' | 'Referral' | 'Outbound' | 'Organic Search' | 'Social' | 'Partner' | 'Event';
    lostReason: string;
    notes: string;
  }>;
  activities: Array<{
    id: string;
    type: 'Task' | 'Call' | 'Email' | 'Meeting' | 'Note' | 'SMS' | 'WhatsApp';
    subject: string;
    body: string;
    status: 'Open' | 'Completed';
    priority: 'Low' | 'Medium' | 'High';
    dueDate: string;
    outcome: string;
    contactId: string;
    contactName: string;
    companyId: string;
    companyName: string;
    dealId: string;
    dealTitle: string;
  }>;
  campaigns: Array<{
    id: string;
    kind: 'Email Template' | 'Sequence' | 'Lead Form' | 'WhatsApp Template' | 'SMS Template';
    name: string;
    subject: string;
    body: string;
    status: 'Draft' | 'Active' | 'Paused';
    sentCount: number;
    replyCount: number;
    conversionCount: number;
    mappedCustomFieldIds: string[];
    formConfig?: LeadFormConfig;
  }>;
  quotes: Array<{
    id: string;
    number: string;
    kind: 'Quote' | 'Invoice';
    title: string;
    dealId: string;
    dealTitle: string;
    companyId: string;
    companyName: string;
    contactId: string;
    contactName: string;
    status: 'Draft' | 'Sent' | 'Accepted' | 'Paid' | 'Overdue';
    issueDate: string;
    dueDate: string;
    taxRate: number;
    discount: number;
    items: Array<{ id: string; description: string; quantity: number; unitPrice: number }>;
    total: number;
    notes: string;
  }>;
  automations: Array<{
    id: string;
    name: string;
    enabled: boolean;
    trigger:
      | 'deal_stage_changed'
      | 'lead_form_submitted'
      | 'quote_paid'
      | 'quote_accepted'
      | 'deal_won'
      | 'contact_created';
    triggerValue: string;
    actionType: 'create_task' | 'send_template' | 'bump_lead_score' | 'create_invoice' | 'mark_deal_won';
    actionParam: string;
    runCount: number;
    lastRunAt?: string | null;
  }>;
  bookingLinks: Array<{
    id: string;
    slug: string;
    title: string;
    durationMinutes: number;
    locationOrUrl: string;
    provider?: BookingProvider;
    externalUrl?: string;
    ownerName?: string;
    availableDays: string[];
    startHour: number;
    endHour: number;
    active: boolean;
    bookingsCount: number;
    customFieldIds: string[];
  }>;
  teamMembers: Array<{
    id: string;
    name: string;
    email: string;
    role: 'Owner' | 'Manager' | 'Sales Rep';
    monthlyQuota: number;
    active: boolean;
  }>;
}

export function buildInitialSeedData(ownerName: string, ownerEmail: string): SeedBundle {
  return {
    companies: [
      {
        id: 'cmp_northstar_roasters',
        name: 'Northstar Roasters Co.',
        domain: 'northstarroasters.com',
        industry: 'Food & Beverage',
        size: '11-50',
        annualRevenue: 2400000,
        phone: '+1 (503) 555-0142',
        city: 'Portland',
        country: 'USA',
        accountType: 'Customer',
        notes: 'Wholesale specialty coffee roaster running 4 regional cafes. Expanding subscription fulfillment.',
      },
      {
        id: 'cmp_bluebell_dental',
        name: 'Bluebell Dental Studio',
        domain: 'bluebelldental.co',
        industry: 'Healthcare',
        size: '1-10',
        annualRevenue: 980000,
        phone: '+1 (512) 555-0198',
        city: 'Austin',
        country: 'USA',
        accountType: 'Prospect',
        notes: 'Independent 2-location dental clinic looking to modernize patient intake and follow-up.',
      },
      {
        id: 'cmp_vanguard_freight',
        name: 'Vanguard Freight & Logistics',
        domain: 'vanguardfreight.io',
        industry: 'Logistics',
        size: '51-200',
        annualRevenue: 8200000,
        phone: '+1 (312) 555-0174',
        city: 'Chicago',
        country: 'USA',
        accountType: 'Prospect',
        notes: 'Regional cold-chain carrier evaluating annual service contract across 3 hubs.',
      },
      {
        id: 'cmp_loom_timber',
        name: 'Loom & Timber Architecture',
        domain: 'loomtimber.design',
        industry: 'Architecture & Design',
        size: '1-10',
        annualRevenue: 1450000,
        phone: '+1 (206) 555-0115',
        city: 'Seattle',
        country: 'USA',
        accountType: 'Customer',
        notes: 'Boutique residential architecture studio. High referral potential for commercial interior partners.',
      },
      {
        id: 'cmp_clearwater_advisory',
        name: 'Clearwater Advisory Group',
        domain: 'clearwateradvisory.com',
        industry: 'Professional Services',
        size: '11-50',
        annualRevenue: 3100000,
        phone: '+1 (617) 555-0163',
        city: 'Boston',
        country: 'USA',
        accountType: 'Partner',
        notes: 'Fractional CFO firm referring SMB founders for quarterly operations retainers.',
      },
    ],
    contacts: [
      {
        id: 'cnt_maya_lin',
        firstName: 'Maya',
        lastName: 'Lin',
        email: 'maya@northstarroasters.com',
        phone: '+1 (503) 555-0148',
        jobTitle: 'Operations Director',
        companyId: 'cmp_northstar_roasters',
        companyName: 'Northstar Roasters Co.',
        lifecycleStage: 'Customer',
        leadStatus: 'Qualified',
        leadScore: 92,
        source: 'Referral',
        tags: ['Key Account', 'Annual Plan'],
        notes: 'Primary champion. Prefers Tuesday morning check-ins and concise ROI summaries.',
        lastContactedAt: offsetDaysISO(-2),
      },
      {
        id: 'cnt_daniel_ortiz',
        firstName: 'Daniel',
        lastName: 'Ortiz',
        email: 'dr.ortiz@bluebelldental.co',
        phone: '+1 (512) 555-0199',
        jobTitle: 'Managing Partner',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        lifecycleStage: 'Opportunity',
        leadStatus: 'Connected',
        leadScore: 84,
        source: 'Inbound Form',
        tags: ['Austin', 'Decision Maker'],
        notes: 'Requested revised 12-month payment schedule before signing.',
        lastContactedAt: offsetDaysISO(-1),
      },
      {
        id: 'cnt_rachel_kovacs',
        firstName: 'Rachel',
        lastName: 'Kovacs',
        email: 'r.kovacs@vanguardfreight.io',
        phone: '+1 (312) 555-0181',
        jobTitle: 'VP of Fleet Operations',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        lifecycleStage: 'Opportunity',
        leadStatus: 'Qualified',
        leadScore: 88,
        source: 'Outbound',
        tags: ['Multi-Site', 'Q4 Target'],
        notes: 'Evaluating proposal alongside two incumbent vendors. Security review cleared.',
        lastContactedAt: offsetDaysISO(-10),
      },
      {
        id: 'cnt_owen_brennan',
        firstName: 'Owen',
        lastName: 'Brennan',
        email: 'owen@loomtimber.design',
        phone: '+1 (206) 555-0122',
        jobTitle: 'Principal Architect',
        companyId: 'cmp_loom_timber',
        companyName: 'Loom & Timber Architecture',
        lifecycleStage: 'Customer',
        leadStatus: 'Qualified',
        leadScore: 79,
        source: 'Organic Search',
        tags: ['Expansion', 'Design'],
        notes: 'Interested in adding 4 additional project seats next quarter.',
        lastContactedAt: offsetDaysISO(-9),
      },
      {
        id: 'cnt_priya_nair',
        firstName: 'Priya',
        lastName: 'Nair',
        email: 'priya@clearwateradvisory.com',
        phone: '+1 (617) 555-0169',
        jobTitle: 'Managing Consultant',
        companyId: 'cmp_clearwater_advisory',
        companyName: 'Clearwater Advisory Group',
        lifecycleStage: 'SQL',
        leadStatus: 'Connected',
        leadScore: 76,
        source: 'Partner',
        tags: ['Partner Channel', 'SMB'],
        notes: 'Co-hosting client workshop next month; warm intro to 3 portfolio founders.',
        lastContactedAt: offsetDaysISO(-4),
      },
      {
        id: 'cnt_sam_alvarez',
        firstName: 'Sam',
        lastName: 'Alvarez',
        email: 'sam@vanguardfreight.io',
        phone: '+1 (312) 555-0188',
        jobTitle: 'Procurement Manager',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        lifecycleStage: 'MQL',
        leadStatus: 'Attempted',
        leadScore: 61,
        source: 'Event',
        tags: ['Procurement'],
        notes: 'Handles vendor onboarding paperwork once Rachel approves scope.',
        lastContactedAt: offsetDaysISO(-5),
      },
      {
        id: 'cnt_hannah_kim',
        firstName: 'Hannah',
        lastName: 'Kim',
        email: 'hannah@bluebelldental.co',
        phone: '+1 (512) 555-0194',
        jobTitle: 'Practice Coordinator',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        lifecycleStage: 'Lead',
        leadStatus: 'New',
        leadScore: 68,
        source: 'Inbound Form',
        tags: ['Onboarding'],
        notes: 'Downloaded implementation checklist via website.',
        lastContactedAt: offsetDaysISO(-11),
      },
      {
        id: 'cnt_lucas_meyer',
        firstName: 'Lucas',
        lastName: 'Meyer',
        email: 'lucas@northstarroasters.com',
        phone: '+1 (503) 555-0155',
        jobTitle: 'Head of Wholesale',
        companyId: 'cmp_northstar_roasters',
        companyName: 'Northstar Roasters Co.',
        lifecycleStage: 'Subscriber',
        leadStatus: 'New',
        leadScore: 34,
        source: 'Social',
        tags: ['Newsletter'],
        notes: 'Subscribed to quarterly product updates.',
        lastContactedAt: offsetDaysISO(-14),
      },
    ],
    deals: [
      {
        id: 'deal_vanguard_rollout',
        pipelineId: 'pipe_sales',
        title: 'Vanguard 3-Hub Operations Suite',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        contactId: 'cnt_rachel_kovacs',
        contactName: 'Rachel Kovacs',
        value: 24500,
        stage: 'Negotiation',
        probability: 80,
        status: 'Open',
        priority: 'High',
        expectedCloseDate: offsetDaysISO(4),
        source: 'Outbound',
        lostReason: '',
        notes: 'Redlines returned by legal. Final pricing review scheduled Friday.',
      },
      {
        id: 'deal_bluebell_intake',
        pipelineId: 'pipe_sales',
        title: 'Bluebell Patient Intake & CRM Rollout',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        contactId: 'cnt_daniel_ortiz',
        contactName: 'Daniel Ortiz',
        value: 8400,
        stage: 'Proposal',
        probability: 60,
        status: 'Open',
        priority: 'High',
        expectedCloseDate: offsetDaysISO(14),
        source: 'Inbound Form',
        lostReason: '',
        notes: 'Sent 2-option proposal (Annual vs Quarterly billing).',
      },
      {
        id: 'deal_clearwater_retainer',
        pipelineId: 'pipe_sales',
        title: 'Clearwater Partner Portal Setup',
        companyId: 'cmp_clearwater_advisory',
        companyName: 'Clearwater Advisory Group',
        contactId: 'cnt_priya_nair',
        contactName: 'Priya Nair',
        value: 11200,
        stage: 'Qualified',
        probability: 35,
        status: 'Open',
        priority: 'Medium',
        expectedCloseDate: offsetDaysISO(21),
        source: 'Partner',
        lostReason: '',
        notes: 'Scope confirmed for 12 advisory consultants.',
      },
      {
        id: 'deal_loom_expansion',
        pipelineId: 'pipe_sales',
        title: 'Loom & Timber Studio Seat Expansion',
        companyId: 'cmp_loom_timber',
        companyName: 'Loom & Timber Architecture',
        contactId: 'cnt_owen_brennan',
        contactName: 'Owen Brennan',
        value: 4800,
        stage: 'Discovery',
        probability: 15,
        status: 'Open',
        priority: 'Low',
        expectedCloseDate: offsetDaysISO(30),
        source: 'Organic Search',
        lostReason: '',
        notes: 'Exploring client portal add-on for residential builds.',
      },
      {
        id: 'deal_northstar_onboarding',
        pipelineId: 'pipe_onboarding',
        title: 'Northstar 4-Cafe Rollout Onboarding',
        companyId: 'cmp_northstar_roasters',
        companyName: 'Northstar Roasters Co.',
        contactId: 'cnt_maya_lin',
        contactName: 'Maya Lin',
        value: 14800,
        stage: 'Team Training',
        probability: 90,
        status: 'Open',
        priority: 'High',
        expectedCloseDate: offsetDaysISO(6),
        source: 'Referral',
        lostReason: '',
        notes: 'Barista shift leads scheduled for CRM intake training.',
      },
      {
        id: 'deal_northstar_annual',
        pipelineId: 'pipe_sales',
        title: 'Northstar Wholesale Renewal',
        companyId: 'cmp_northstar_roasters',
        companyName: 'Northstar Roasters Co.',
        contactId: 'cnt_maya_lin',
        contactName: 'Maya Lin',
        value: 14800,
        stage: 'Closed Won',
        probability: 100,
        status: 'Won',
        priority: 'High',
        expectedCloseDate: offsetDaysISO(-4),
        source: 'Referral',
        lostReason: '',
        notes: 'Signed 12-month renewal with automated invoicing enabled.',
      },
      {
        id: 'deal_loom_initial',
        pipelineId: 'pipe_sales',
        title: 'Loom & Timber Core Workspace',
        companyId: 'cmp_loom_timber',
        companyName: 'Loom & Timber Architecture',
        contactId: 'cnt_owen_brennan',
        contactName: 'Owen Brennan',
        value: 6200,
        stage: 'Closed Won',
        probability: 100,
        status: 'Won',
        priority: 'Medium',
        expectedCloseDate: offsetDaysISO(-12),
        source: 'Organic Search',
        lostReason: '',
        notes: 'Onboarded 6 architects in 48 hours.',
      },
      {
        id: 'deal_legacy_pilot',
        pipelineId: 'pipe_sales',
        title: 'Vanguard Warehouse Pilot',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        contactId: 'cnt_sam_alvarez',
        contactName: 'Sam Alvarez',
        value: 5500,
        stage: 'Closed Lost',
        probability: 0,
        status: 'Lost',
        priority: 'Low',
        expectedCloseDate: offsetDaysISO(-18),
        source: 'Event',
        lostReason: 'Consolidated into larger 3-hub enterprise agreement',
        notes: 'Superseded by Vanguard 3-Hub Operations Suite.',
      },
    ],
    activities: [
      {
        id: 'act_vanguard_pricing_call',
        type: 'Call',
        subject: 'Final MSA & pricing alignment call with Rachel',
        body: 'Walk through volume discount tier and confirm go-live onboarding dates for Chicago & Milwaukee.',
        status: 'Open',
        priority: 'High',
        dueDate: todayISO(),
        outcome: '',
        contactId: 'cnt_rachel_kovacs',
        contactName: 'Rachel Kovacs',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        dealId: 'deal_vanguard_rollout',
        dealTitle: 'Vanguard 3-Hub Operations Suite',
      },
      {
        id: 'act_bluebell_followup',
        type: 'Task',
        subject: 'Follow up on Bluebell Dental proposal signature',
        body: 'Send quote link with quarterly payment terms option highlighted.',
        status: 'Open',
        priority: 'High',
        dueDate: offsetDaysISO(-1),
        outcome: '',
        contactId: 'cnt_daniel_ortiz',
        contactName: 'Daniel Ortiz',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        dealId: 'deal_bluebell_intake',
        dealTitle: 'Bluebell Patient Intake & CRM Rollout',
      },
      {
        id: 'act_clearwater_demo',
        type: 'Meeting',
        subject: 'Partner portal workflow walkthrough',
        body: 'Screen share client referral tracking dashboard with Priya and 2 partners.',
        status: 'Open',
        priority: 'Medium',
        dueDate: offsetDaysISO(2),
        outcome: '',
        contactId: 'cnt_priya_nair',
        contactName: 'Priya Nair',
        companyId: 'cmp_clearwater_advisory',
        companyName: 'Clearwater Advisory Group',
        dealId: 'deal_clearwater_retainer',
        dealTitle: 'Clearwater Partner Portal Setup',
      },
      {
        id: 'act_hannah_welcome',
        type: 'Email',
        subject: 'Send onboarding checklist & setup video to Hannah',
        body: 'Include 10-minute quickstart link so front-desk staff can preview intake forms.',
        status: 'Open',
        priority: 'Low',
        dueDate: offsetDaysISO(3),
        outcome: '',
        contactId: 'cnt_hannah_kim',
        contactName: 'Hannah Kim',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        dealId: 'deal_bluebell_intake',
        dealTitle: 'Bluebell Patient Intake & CRM Rollout',
      },
      {
        id: 'act_northstar_renewal_note',
        type: 'Note',
        subject: 'Q4 QBR & renewal signed',
        body: 'Maya confirmed 100% team adoption across 4 cafes. Interested in wholesale referral program.',
        status: 'Completed',
        priority: 'Medium',
        dueDate: offsetDaysISO(-4),
        outcome: 'Renewal Closed Won',
        contactId: 'cnt_maya_lin',
        contactName: 'Maya Lin',
        companyId: 'cmp_northstar_roasters',
        companyName: 'Northstar Roasters Co.',
        dealId: 'deal_northstar_annual',
        dealTitle: 'Northstar Wholesale Renewal',
      },
      {
        id: 'act_vanguard_security_email',
        type: 'Email',
        subject: 'Delivered SOC-2 & data retention packet',
        body: 'Emailed compliance overview to Rachel and Sam. Procurement marked security review passed.',
        status: 'Completed',
        priority: 'High',
        dueDate: offsetDaysISO(-3),
        outcome: 'Security Approved',
        contactId: 'cnt_rachel_kovacs',
        contactName: 'Rachel Kovacs',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        dealId: 'deal_vanguard_rollout',
        dealTitle: 'Vanguard 3-Hub Operations Suite',
      },
      {
        id: 'act_bluebell_discovery_call',
        type: 'Call',
        subject: 'Discovery call — 2-clinic patient intake bottlenecks',
        body: 'Currently losing ~12 leads/month to missed voicemails. Clear ROI at 2 new patients/month.',
        status: 'Completed',
        priority: 'Medium',
        dueDate: offsetDaysISO(-6),
        outcome: 'Connected · Demo Scheduled',
        contactId: 'cnt_daniel_ortiz',
        contactName: 'Daniel Ortiz',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        dealId: 'deal_bluebell_intake',
        dealTitle: 'Bluebell Patient Intake & CRM Rollout',
      },
    ],
    campaigns: [
      {
        id: 'camp_intro_template',
        kind: 'Email Template',
        name: 'Warm Intro — Small Business Demo',
        subject: 'Quick workflow idea for {{company_name}}',
        body: 'Hi {{first_name}},\n\nLoved learning about what the team at {{company_name}} is building. Most small teams we work with cut manual follow-up time in half within their first two weeks.\n\nDo you have 15 minutes Thursday afternoon for a tailored walkthrough?\n\nBest regards,',
        status: 'Active',
        sentCount: 42,
        replyCount: 16,
        conversionCount: 9,
        mappedCustomFieldIds: [],
      },
      {
        id: 'camp_whatsapp_nudge',
        kind: 'WhatsApp Template',
        name: 'WhatsApp Quick Proposal Check-in',
        subject: 'Proposal check-in',
        body: 'Hi {{first_name}}! Just checking in on the proposal we sent for {{company_name}}. Happy to hop on a quick 5-min call or adjust the billing schedule if helpful.',
        status: 'Active',
        sentCount: 19,
        replyCount: 14,
        conversionCount: 6,
        mappedCustomFieldIds: [],
      },
      {
        id: 'camp_sms_appointment',
        kind: 'SMS Template',
        name: 'SMS Meeting Confirmation',
        subject: 'Meeting reminder',
        body: 'Hi {{first_name}}, confirming our quick walkthrough for {{company_name}} today! Reply here if you need to shift times.',
        status: 'Active',
        sentCount: 24,
        replyCount: 18,
        conversionCount: 11,
        mappedCustomFieldIds: [],
      },
      {
        id: 'camp_proposal_nudge',
        kind: 'Sequence',
        name: '3-Step Proposal Follow-Up Sequence',
        subject: 'Next steps on {{company_name}} proposal',
        body: 'Hi {{first_name}},\n\nChecking in on the proposal we sent over for {{company_name}}. Happy to adjust the rollout timeline or billing cadence so it fits your quarterly budget.\n\nLet me know what questions came up on your side.',
        status: 'Active',
        sentCount: 28,
        replyCount: 12,
        conversionCount: 7,
        mappedCustomFieldIds: [],
      },
      {
        id: 'camp_website_lead_form',
        kind: 'Lead Form',
        name: 'Website Request-a-Quote Form',
        subject: 'Request a Tailored CRM & Onboarding Quote',
        body: 'Tell us a bit about your team and timeline—our specialists reply within one business day.',
        status: 'Active',
        sentCount: 64,
        replyCount: 31,
        conversionCount: 18,
        mappedCustomFieldIds: ['cf_budget_tier'],
        formConfig: createDefaultLeadFormConfig({
          name: 'Website Request-a-Quote Form',
          subject: 'Request a Tailored Quote',
          body: 'Tell us about your team and goals—we reply within one business day.',
        }),
      },
    ],
    quotes: [
      {
        id: 'qt_bluebell_proposal',
        number: 'QT-1042',
        kind: 'Quote',
        title: 'Patient Intake & CRM Rollout (2 Clinics)',
        dealId: 'deal_bluebell_intake',
        dealTitle: 'Bluebell Patient Intake & CRM Rollout',
        companyId: 'cmp_bluebell_dental',
        companyName: 'Bluebell Dental Studio',
        contactId: 'cnt_daniel_ortiz',
        contactName: 'Daniel Ortiz',
        status: 'Sent',
        issueDate: offsetDaysISO(-3),
        dueDate: offsetDaysISO(11),
        taxRate: 0,
        discount: 400,
        items: [
          { id: 'qi_1', description: 'Veylo Business Annual Workspace (10 seats)', quantity: 1, unitPrice: 6000 },
          { id: 'qi_2', description: 'Patient Intake Form & SMS Setup', quantity: 2, unitPrice: 1400 },
        ],
        total: 8400,
        notes: 'Valid for 14 days. Quarterly split billing available upon signature.',
      },
      {
        id: 'qt_vanguard_draft',
        number: 'QT-1045',
        kind: 'Quote',
        title: 'Vanguard 3-Hub Enterprise Deployment',
        dealId: 'deal_vanguard_rollout',
        dealTitle: 'Vanguard 3-Hub Operations Suite',
        companyId: 'cmp_vanguard_freight',
        companyName: 'Vanguard Freight & Logistics',
        contactId: 'cnt_rachel_kovacs',
        contactName: 'Rachel Kovacs',
        status: 'Accepted',
        issueDate: offsetDaysISO(-2),
        dueDate: offsetDaysISO(12),
        taxRate: 0,
        discount: 1500,
        items: [
          { id: 'qi_3', description: 'Multi-Hub Fleet CRM License (Annual)', quantity: 3, unitPrice: 7500 },
          { id: 'qi_4', description: 'Dedicated Data Migration & Team Training', quantity: 1, unitPrice: 3500 },
        ],
        total: 24500,
        notes: 'Security & legal MSA approved.',
      },
      {
        id: 'inv_northstar_paid',
        number: 'INV-2081',
        kind: 'Invoice',
        title: 'Northstar 12-Month Wholesale Renewal',
        dealId: 'deal_northstar_annual',
        dealTitle: 'Northstar Wholesale Renewal',
        companyId: 'cmp_northstar_roasters',
        companyName: 'Northstar Roasters Co.',
        contactId: 'cnt_maya_lin',
        contactName: 'Maya Lin',
        status: 'Paid',
        issueDate: offsetDaysISO(-6),
        dueDate: offsetDaysISO(-1),
        taxRate: 0,
        discount: 0,
        items: [
          { id: 'qi_5', description: 'Wholesale Account Suite (4 Cafe Locations)', quantity: 1, unitPrice: 14800 },
        ],
        total: 14800,
        notes: 'Paid via ACH transfer.',
      },
      {
        id: 'inv_loom_overdue',
        number: 'INV-2084',
        kind: 'Invoice',
        title: 'Loom & Timber Additional Architect Seats',
        dealId: 'deal_loom_initial',
        dealTitle: 'Loom & Timber Core Workspace',
        companyId: 'cmp_loom_timber',
        companyName: 'Loom & Timber Architecture',
        contactId: 'cnt_owen_brennan',
        contactName: 'Owen Brennan',
        status: 'Overdue',
        issueDate: offsetDaysISO(-19),
        dueDate: offsetDaysISO(-5),
        taxRate: 0,
        discount: 0,
        items: [
          { id: 'qi_6', description: 'Workspace License & Client Portal Add-on', quantity: 1, unitPrice: 6200 },
        ],
        total: 6200,
        notes: 'Reminder pending for Owen.',
      },
    ],
    automations: [
      {
        id: 'auto_new_contact_followup',
        name: 'New Contact → Create 24-hour Discovery Follow-Up Task',
        enabled: true,
        trigger: 'contact_created',
        triggerValue: 'Any',
        actionType: 'create_task',
        actionParam: 'Introductory discovery call & qualification check-in',
        runCount: 12,
        lastRunAt: offsetDaysISO(-1),
      },
      {
        id: 'auto_proposal_followup',
        name: 'Create 3-day follow-up task when Deal reaches Proposal',
        enabled: true,
        trigger: 'deal_stage_changed',
        triggerValue: 'Proposal',
        actionType: 'create_task',
        actionParam: 'Follow up on sent proposal & answer pricing questions',
        runCount: 7,
        lastRunAt: offsetDaysISO(-2),
      },
      {
        id: 'auto_quote_accepted_won',
        name: 'Quote Accepted → Move Linked Deal to Closed Won',
        enabled: true,
        trigger: 'quote_accepted',
        triggerValue: 'Any',
        actionType: 'mark_deal_won',
        actionParam: 'Closed Won',
        runCount: 5,
        lastRunAt: offsetDaysISO(-2),
      },
      {
        id: 'auto_deal_won_onboarding',
        name: 'Deal Won → Create Onboarding Kickoff Task',
        enabled: true,
        trigger: 'deal_won',
        triggerValue: 'Any',
        actionType: 'create_task',
        actionParam: 'Schedule kickoff & workspace provisioning call',
        runCount: 4,
        lastRunAt: offsetDaysISO(-4),
      },
    ],
    bookingLinks: [
      {
        id: 'book_discovery_15',
        slug: '15-min-discovery',
        title: '15-Min Discovery & Workflow Walkthrough',
        durationMinutes: 15,
        locationOrUrl: 'Google Meet · Cal.com',
        provider: 'calcom',
        externalUrl: '',
        ownerName,
        availableDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        startHour: 9,
        endHour: 17,
        active: true,
        bookingsCount: 14,
        customFieldIds: ['cf_budget_tier'],
      },
      {
        id: 'book_proposal_30',
        slug: '30-min-proposal-review',
        title: '30-Min Proposal & Pricing Review',
        durationMinutes: 30,
        locationOrUrl: 'Google Calendar Appointment Schedule',
        provider: 'google_calendar',
        externalUrl: '',
        ownerName,
        availableDays: ['Tue', 'Wed', 'Thu'],
        startHour: 10,
        endHour: 16,
        active: true,
        bookingsCount: 8,
        customFieldIds: [],
      },
    ],
    teamMembers: [
      {
        id: 'tm_owner',
        name: ownerName,
        email: ownerEmail,
        role: 'Owner',
        monthlyQuota: 25000,
        active: true,
      },
      {
        id: 'tm_claire_reed',
        name: 'Claire Reed',
        email: 'claire@kestrel-workspace.local',
        role: 'Sales Rep',
        monthlyQuota: 15000,
        active: true,
      },
      {
        id: 'tm_marcus_cole',
        name: 'Marcus Cole',
        email: 'marcus@kestrel-workspace.local',
        role: 'Sales Rep',
        monthlyQuota: 12000,
        active: true,
      },
    ],
  };
}
