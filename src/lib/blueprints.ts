import {
  CampaignKind,
  CustomFieldDefinition,
  PipelineDefinition,
} from '../types/crm';

export interface IndustryBlueprint {
  id: string;
  name: string;
  industryLabel: string;
  tagline: string;
  pipelines: PipelineDefinition[];
  customFields: CustomFieldDefinition[];
  starterCampaigns: Array<{
    kind: CampaignKind;
    name: string;
    subject: string;
    body: string;
  }>;
}

export const INDUSTRY_BLUEPRINTS: IndustryBlueprint[] = [
  {
    id: 'bp_agency',
    name: 'Creative & Digital Agency',
    industryLabel: 'Agency & Consulting',
    tagline: 'Retainer & project scoping pipeline, scope-tier fields, and SOW follow-ups.',
    pipelines: [
      {
        id: 'pipe_sales',
        name: 'Client Retainers',
        stages: [
          { id: 'ag_1', stage: 'Discovery Call', defaultProbability: 20, kind: 'open' },
          { id: 'ag_2', stage: 'Scope & Audit', defaultProbability: 45, kind: 'open' },
          { id: 'ag_3', stage: 'Proposal & SOW', defaultProbability: 70, kind: 'open' },
          { id: 'ag_4', stage: 'Contract Review', defaultProbability: 85, kind: 'open' },
          { id: 'ag_won', stage: 'Retainer Signed', defaultProbability: 100, kind: 'won' },
          { id: 'ag_lost', stage: 'Closed Lost', defaultProbability: 0, kind: 'lost' },
        ],
      },
      {
        id: 'pipe_onboarding',
        name: 'Client Delivery',
        stages: [
          { id: 'ag_d1', stage: 'Kickoff & Assets', defaultProbability: 30, kind: 'open' },
          { id: 'ag_d2', stage: 'Creative Sprint', defaultProbability: 65, kind: 'open' },
          { id: 'ag_d3', stage: 'Client Review', defaultProbability: 90, kind: 'open' },
          { id: 'ag_dwon', stage: 'Launched', defaultProbability: 100, kind: 'won' },
          { id: 'ag_dlost', stage: 'Paused', defaultProbability: 0, kind: 'lost' },
        ],
      },
    ],
    customFields: [
      {
        id: 'cf_agency_retainer',
        entity: 'deal',
        label: 'Engagement Model',
        type: 'select',
        options: ['Monthly Retainer', 'Fixed Sprint', 'Advisory'],
      },
      {
        id: 'cf_agency_budget',
        entity: 'contact',
        label: 'Monthly Budget Range',
        type: 'select',
        options: ['$2k–$5k/mo', '$5k–$12k/mo', '$12k+/mo'],
      },
    ],
    starterCampaigns: [
      {
        kind: 'WhatsApp Template',
        name: 'Agency Discovery Recap (WhatsApp)',
        subject: 'Quick recap from our agency intro',
        body: 'Hi {{first_name}}! Great chatting about {{company_name}}. Just sent over the draft scope & timeline—let me know if you want to adjust any deliverables before Friday.',
      },
    ],
  },
  {
    id: 'bp_clinic',
    name: 'Clinic & Wellness Practice',
    industryLabel: 'Healthcare & Wellness',
    tagline: 'Patient consultation funnel, insurance/plan tracking, and WhatsApp reminders.',
    pipelines: [
      {
        id: 'pipe_sales',
        name: 'Patient Consultations',
        stages: [
          { id: 'cl_1', stage: 'Inquiry Received', defaultProbability: 20, kind: 'open' },
          { id: 'cl_2', stage: 'Consult Booked', defaultProbability: 50, kind: 'open' },
          { id: 'cl_3', stage: 'Treatment Plan Sent', defaultProbability: 75, kind: 'open' },
          { id: 'cl_won', stage: 'Plan Enrolled', defaultProbability: 100, kind: 'won' },
          { id: 'cl_lost', stage: 'Declined / Deferred', defaultProbability: 0, kind: 'lost' },
        ],
      },
      {
        id: 'pipe_onboarding',
        name: 'Care Follow-Up',
        stages: [
          { id: 'cl_f1', stage: 'First Visit Completed', defaultProbability: 50, kind: 'open' },
          { id: 'cl_f2', stage: '30-Day Check-in', defaultProbability: 85, kind: 'open' },
          { id: 'cl_fwon', stage: 'Active Care Plan', defaultProbability: 100, kind: 'won' },
          { id: 'cl_flost', stage: 'Inactive', defaultProbability: 0, kind: 'lost' },
        ],
      },
    ],
    customFields: [
      {
        id: 'cf_clinic_location',
        entity: 'contact',
        label: 'Preferred Clinic Branch',
        type: 'select',
        options: ['Main Downtown', 'Northside Studio', 'Telehealth'],
      },
      {
        id: 'cf_clinic_pkg',
        entity: 'deal',
        label: 'Care Package Tier',
        type: 'select',
        options: ['Single Visit', '6-Session Plan', 'Annual Membership'],
      },
    ],
    starterCampaigns: [
      {
        kind: 'SMS Template',
        name: 'Consultation Reminder (SMS)',
        subject: 'Appointment reminder',
        body: 'Hi {{first_name}}, looking forward to seeing you for your consultation! Reply YES to confirm or let us know if you need to reschedule.',
      },
    ],
  },
  {
    id: 'bp_home_services',
    name: 'Home & Local Services',
    industryLabel: 'Field & Home Services',
    tagline: 'Site estimate pipeline, property type fields, and rapid SMS quote follow-ups.',
    pipelines: [
      {
        id: 'pipe_sales',
        name: 'Estimates & Jobs',
        stages: [
          { id: 'hs_1', stage: 'Estimate Requested', defaultProbability: 20, kind: 'open' },
          { id: 'hs_2', stage: 'Site Visit Scheduled', defaultProbability: 45, kind: 'open' },
          { id: 'hs_3', stage: 'Quote Delivered', defaultProbability: 70, kind: 'open' },
          { id: 'hs_4', stage: 'Deposit Pending', defaultProbability: 90, kind: 'open' },
          { id: 'hs_won', stage: 'Job Booked', defaultProbability: 100, kind: 'won' },
          { id: 'hs_lost', stage: 'Lost Estimate', defaultProbability: 0, kind: 'lost' },
        ],
      },
      {
        id: 'pipe_onboarding',
        name: 'Job Execution',
        stages: [
          { id: 'hs_j1', stage: 'Materials Ordered', defaultProbability: 40, kind: 'open' },
          { id: 'hs_j2', stage: 'Work In Progress', defaultProbability: 75, kind: 'open' },
          { id: 'hs_jwon', stage: 'Final Inspection Paid', defaultProbability: 100, kind: 'won' },
          { id: 'hs_jlost', stage: 'Cancelled', defaultProbability: 0, kind: 'lost' },
        ],
      },
    ],
    customFields: [
      {
        id: 'cf_hs_property',
        entity: 'deal',
        label: 'Property Type',
        type: 'select',
        options: ['Residential', 'Multi-Family', 'Commercial'],
      },
      {
        id: 'cf_hs_urgency',
        entity: 'contact',
        label: 'Service Urgency',
        type: 'select',
        options: ['Emergency (48h)', 'This Month', 'Planning Ahead'],
      },
    ],
    starterCampaigns: [
      {
        kind: 'SMS Template',
        name: 'On-My-Way & Quote SMS',
        subject: 'Site estimate update',
        body: 'Hi {{first_name}}, we finished preparing the estimate for {{company_name}}. Check your inbox and reply here anytime with questions!',
      },
    ],
  },
  {
    id: 'bp_wholesale',
    name: 'B2B Wholesale & Distribution',
    industryLabel: 'B2B Wholesale & Supply',
    tagline: 'Sample evaluation pipeline, account credit terms, and quarterly reorder tracking.',
    pipelines: [
      {
        id: 'pipe_sales',
        name: 'Wholesale Accounts',
        stages: [
          { id: 'ws_1', stage: 'Sample Request', defaultProbability: 20, kind: 'open' },
          { id: 'ws_2', stage: 'Price Sheet Sent', defaultProbability: 45, kind: 'open' },
          { id: 'ws_3', stage: 'Trial Order', defaultProbability: 75, kind: 'open' },
          { id: 'ws_won', stage: 'Standing Account', defaultProbability: 100, kind: 'won' },
          { id: 'ws_lost', stage: 'Closed Lost', defaultProbability: 0, kind: 'lost' },
        ],
      },
      {
        id: 'pipe_onboarding',
        name: 'Quarterly Reorders',
        stages: [
          { id: 'ws_r1', stage: 'Reorder Due', defaultProbability: 50, kind: 'open' },
          { id: 'ws_r2', stage: 'PO Confirmed', defaultProbability: 85, kind: 'open' },
          { id: 'ws_rwon', stage: 'Shipped & Invoiced', defaultProbability: 100, kind: 'won' },
          { id: 'ws_rlost', stage: 'Skipped Quarter', defaultProbability: 0, kind: 'lost' },
        ],
      },
    ],
    customFields: [
      {
        id: 'cf_ws_terms',
        entity: 'company',
        label: 'Payment Terms',
        type: 'select',
        options: ['Prepaid', 'Net 15', 'Net 30', 'Net 60'],
      },
      {
        id: 'cf_ws_volume',
        entity: 'deal',
        label: 'Order Cadence',
        type: 'select',
        options: ['Weekly', 'Bi-Weekly', 'Monthly', 'Quarterly'],
      },
    ],
    starterCampaigns: [
      {
        kind: 'WhatsApp Template',
        name: 'Wholesale Reorder Ping (WhatsApp)',
        subject: 'Quarterly stock check',
        body: 'Hey {{first_name}}, checking in on inventory levels at {{company_name}}. Want me to lock in your next shipment on standard Net-30 terms?',
      },
    ],
  },
];
