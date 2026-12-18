export type VeyloAiTaskType =
  | 'chat'
  | 'extract_crm'
  | 'draft_outreach'
  | 'deal_coach'
  | 'generate_quote'
  | 'generate_invoice'
  | 'batch_wrapup'
  | 'morning_briefing'
  | 'lead_qualification'
  | 'csv_mapping';

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface VeyloAiTaskInfo {
  id: VeyloAiTaskType;
  label: string;
  description: string;
  costRequests: number;
}

export const VEYLO_AI_TASKS: Record<VeyloAiTaskType, VeyloAiTaskInfo> = {
  chat: {
    id: 'chat',
    label: 'Veylo AI Assistant',
    description: 'Ask questions across your workspace context, pipeline, and customer workflows.',
    costRequests: 1,
  },
  extract_crm: {
    id: 'extract_crm',
    label: 'Smart Note & Voice Capture',
    description: 'Extract structured contacts, deals, notes, and follow-up tasks from text, voice, or images.',
    costRequests: 1,
  },
  draft_outreach: {
    id: 'draft_outreach',
    label: 'Outreach Draft',
    description: 'Draft tailored follow-up messages for email, WhatsApp, or SMS.',
    costRequests: 1,
  },
  deal_coach: {
    id: 'deal_coach',
    label: 'Deal Next-Step Coach',
    description: 'Assess deal momentum, risks, and high-leverage next actions.',
    costRequests: 1,
  },
  generate_quote: {
    id: 'generate_quote',
    label: 'AI Quote Builder',
    description: 'Generate structured quote line items and scope terms from a short brief.',
    costRequests: 1,
  },
  generate_invoice: {
    id: 'generate_invoice',
    label: 'AI Invoice Builder',
    description: 'Generate itemized invoice line items, taxes, payment terms, and due-date notes.',
    costRequests: 1,
  },
  batch_wrapup: {
    id: 'batch_wrapup',
    label: 'Daily Wrap-Up',
    description: 'Summarize end-of-day updates into clean CRM actions and follow-ups.',
    costRequests: 1,
  },
  morning_briefing: {
    id: 'morning_briefing',
    label: 'Morning Briefing',
    description: 'On-demand prioritization briefing for overdue follow-ups, active deals, and today’s schedule.',
    costRequests: 1,
  },
  lead_qualification: {
    id: 'lead_qualification',
    label: 'Lead Qualification',
    description: 'Score lead readiness, identify missing discovery details, and recommend next outreach.',
    costRequests: 1,
  },
  csv_mapping: {
    id: 'csv_mapping',
    label: 'CSV Column Mapping',
    description: 'Suggest field mappings for ambiguous spreadsheet headers before you preview and confirm import.',
    costRequests: 1,
  },
};

export interface AiProgressStageDefinition {
  step: number;
  label: string;
  events: string[];
}

export const VEYLO_AI_PROGRESS_STAGES: AiProgressStageDefinition[] = [
  { step: 1, label: 'Request Received', events: ['request_received'] },
  { step: 2, label: 'Checking AI Credits', events: ['credits_reserved'] },
  { step: 3, label: 'Preparing Request', events: ['payload_prepared'] },
  { step: 4, label: 'Generating Response', events: ['processing', 'retry_pending'] },
  { step: 5, label: 'Receiving Response', events: ['response_received', 'result_persisted'] },
  { step: 6, label: 'Ready for Review', events: ['completed'] },
];

export const VEYLO_AI_BRAND_NAME = 'Veylo AI';
