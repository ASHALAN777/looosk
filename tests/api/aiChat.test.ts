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

  it('uses process.env.GEMINI_MODEL across chat and audio transcription (defaulting to gemini-2.5-flash)', async () => {
    const prev = process.env.GEMINI_MODEL;
    try {
      delete process.env.GEMINI_MODEL;
      const createDefault = vi.fn().mockResolvedValue({
        output_text: 'Ok',
        outputs: [{ type: 'text', text: 'Ok' }],
      });
      await executeVeyloAiTask(
        'chat',
        { messages: [{ role: 'user', content: 'Hi' }] },
        {
          apiKey: 'test-key',
          clientFactory: () => ({ interactions: { create: createDefault } }) as unknown as GoogleGenAI,
        }
      );
      expect(createDefault.mock.calls[0][0].model).toBe('gemini-2.5-flash');

      process.env.GEMINI_MODEL = 'gemini-custom-test-model';
      const createCustom = vi.fn().mockResolvedValue({
        output_text: '{"summary":"ok","contact":{"firstName":"","lastName":"","email":"","phone":"","jobTitle":"","notes":""},"company":{"name":"","domain":"","industry":"","city":""},"deal":{"title":"","value":0,"stage":"Discovery","priority":"Medium","notes":""},"task":{"subject":"","body":"","daysFromToday":1}}',
      });
      const createAudio = vi.fn().mockResolvedValue({
        output_text: 'Called Maya at Harbor Roasters.',
      });
      await executeVeyloAiTask(
        'extract_crm',
        { text: '', mediaBase64: 'AAAA', mediaMimeType: 'audio/webm' },
        {
          apiKey: 'test-key',
          audioClientFactory: () => ({ interactions: { create: createAudio } }) as unknown as GoogleGenAI,
          clientFactory: () => ({ interactions: { create: createCustom } }) as unknown as GoogleGenAI,
        }
      );
      expect(createAudio.mock.calls[0][0].model).toBe('gemini-custom-test-model');
      expect(createCustom.mock.calls[0][0].model).toBe('gemini-custom-test-model');
    } finally {
      if (prev === undefined) delete process.env.GEMINI_MODEL;
      else process.env.GEMINI_MODEL = prev;
    }
  });
});
