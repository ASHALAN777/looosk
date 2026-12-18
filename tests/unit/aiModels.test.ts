import { describe, expect, it } from 'vitest';
import {
  VEYLO_AI_BRAND_NAME,
  VEYLO_AI_PROGRESS_STAGES,
  VEYLO_AI_TASKS,
} from '../../src/lib/aiModels';

describe('Veylo AI Managed Catalog & Progress Stages', () => {
  it('exposes strictly Veylo AI branding with zero provider/model leakage', () => {
    expect(VEYLO_AI_BRAND_NAME).toBe('Veylo AI');
    const serialized = JSON.stringify({ VEYLO_AI_TASKS, VEYLO_AI_PROGRESS_STAGES }).toLowerCase();
    for (const forbidden of [
      'gemini',
      'openai',
      'groq',
      'openrouter',
      'custom-api',
      'whisper',
      'gpt-',
      'claude',
      'generativelanguage',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('defines all 10 managed Veylo AI tasks with positive request costs', () => {
    const taskKeys = [
      'chat',
      'extract_crm',
      'draft_outreach',
      'deal_coach',
      'generate_quote',
      'generate_invoice',
      'batch_wrapup',
      'morning_briefing',
      'lead_qualification',
      'csv_mapping',
    ] as const;
    for (const key of taskKeys) {
      expect(VEYLO_AI_TASKS[key]).toBeDefined();
      expect(VEYLO_AI_TASKS[key].costRequests).toBeGreaterThanOrEqual(1);
    }
  });

  it('defines the 6-stage real-time live progress timeline without fake ETAs or percentages', () => {
    expect(VEYLO_AI_PROGRESS_STAGES).toHaveLength(6);
    expect(VEYLO_AI_PROGRESS_STAGES.map((s) => s.label)).toEqual([
      'Request Received',
      'Checking AI Credits',
      'Preparing Request',
      'Generating Response',
      'Receiving Response',
      'Ready for Review',
    ]);
  });
});
