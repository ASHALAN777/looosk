import { describe, expect, it, vi } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import {
  executeVeyloAiTask,
  scrubAiConfidentialDetails,
  toPublicAiError,
} from '../../src/lib/aiChatService';

describe('Veylo AI Server Gateway (Managed Interactions API)', () => {
  it('routes chat through ai.interactions.create with store: false and never leaks provider details', async () => {
    const createMock = vi.fn().mockResolvedValue({
      output_text: 'Focus on your top 3 Proposal-stage deals first.',
      outputs: [{ type: 'text', text: 'Focus on your top 3 Proposal-stage deals first.' }],
    });

    const out = await executeVeyloAiTask(
      'chat',
      {
        messages: [{ role: 'user', content: 'What should I prioritize?' }],
        crmContext: '3 open deals in Proposal',
      },
      {
        apiKey: 'AIzaTestSecretKeyShouldNeverLeak123',
        clientFactory: () =>
          ({
            interactions: { create: createMock },
          }) as unknown as GoogleGenAI,
      }
    );

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0][0].store).toBe(false);
    expect(JSON.stringify(out)).toContain('Proposal-stage');
    expect(JSON.stringify(out)).not.toContain('AIzaTestSecretKeyShouldNeverLeak123');
    expect(JSON.stringify(out).toLowerCase()).not.toContain('gemini');
  });

  it('scrubs upstream keys, URLs, and vendor names from error messages', () => {
    const raw =
      'Request to https://generativelanguage.googleapis.com/v1beta?key=AIzaFakeKey999 failed for gemini-4-hydrogen';
    const scrubbed = scrubAiConfidentialDetails(raw);
    expect(scrubbed).not.toContain('AIzaFakeKey999');
    expect(scrubbed.toLowerCase()).not.toContain('generativelanguage');
    expect(scrubbed.toLowerCase()).not.toContain('gemini');

    const pub = toPublicAiError(new Error(raw));
    expect(pub.message).not.toContain('AIzaFakeKey999');
    expect(pub.message.toLowerCase()).not.toContain('gemini');
  });

  it('executes generate_quote with structured lineItems without leaking provider names', async () => {
    const jsonText = JSON.stringify({
      title: 'Enterprise Advisory',
      terms: 'Net 15',
      lineItems: [{ description: 'Onboarding', quantity: 1, unitPrice: 12500 }],
    });
    const createMock = vi.fn().mockResolvedValue({
      output_text: jsonText,
      outputs: [{ type: 'text', text: jsonText }],
    });

    const out = await executeVeyloAiTask(
      'generate_quote',
      {
        brief: 'Enterprise onboarding package',
        currency: 'USD',
      },
      {
        apiKey: 'test-key',
        clientFactory: () => ({ interactions: { create: createMock } }) as unknown as GoogleGenAI,
      }
    );

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0][0].store).toBe(false);
    expect(out.taskType).toBe('generate_quote');
    expect(
      (out.result as { lineItems: Array<{ description: string; unitPrice: number }> }).lineItems[0]
        .unitPrice
    ).toBe(12500);
    expect(JSON.stringify(out).toLowerCase()).not.toContain('gemini');
  });
});
