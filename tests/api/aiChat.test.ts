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

  it('uses process.env.GEMINI_MODEL across chat and audio transcription (defaulting to gemini-3.1-flash-lite)', async () => {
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
      expect(createDefault.mock.calls[0][0].model).toBe('gemini-3.1-flash-lite');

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

  it('falls back to ai.models.generateContent (v1beta) across chat, note extraction, audio, and image OCR', async () => {
    const prev = process.env.GEMINI_MODEL;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      delete process.env.GEMINI_MODEL;
      const interactions404 = vi.fn().mockRejectedValue(
        Object.assign(new Error('interactions endpoint not found'), { status: 404 })
      );
      const chatGenerateContent = vi.fn().mockResolvedValue({
        text: 'Recovered via v1beta generateContent.',
      });

      const chatOut = await executeVeyloAiTask(
        'chat',
        { messages: [{ role: 'user', content: 'Summarize pipeline' }] },
        {
          apiKey: 'AIzaSecretShouldNotAppear',
          clientFactory: () =>
            ({
              interactions: { create: interactions404 },
              models: { generateContent: chatGenerateContent },
            }) as unknown as GoogleGenAI,
        }
      );
      expect(chatGenerateContent).toHaveBeenCalledTimes(1);
      expect(chatGenerateContent.mock.calls[0][0].model).toBe('gemini-3.1-flash-lite');
      expect(JSON.stringify(chatOut)).toContain('Recovered via v1beta');

      const jsonText = JSON.stringify({
        summary: 'Met Maya at Harbor Roasters',
        contact: { firstName: 'Maya', lastName: 'Lin', email: '', phone: '', jobTitle: '', notes: '' },
        company: { name: 'Harbor Roasters', domain: '', industry: '', city: '' },
        deal: { title: 'Coffee supply', value: 12000, stage: 'Discovery', priority: 'Medium', notes: '' },
        task: { subject: 'Follow up', body: '', daysFromToday: 2 },
      });
      const extractGenerateContent = vi.fn().mockResolvedValue({ text: jsonText });
      const audioGenerateContent = vi.fn().mockResolvedValue({ text: 'Voice memo transcript ok' });

      await executeVeyloAiTask(
        'extract_crm',
        { text: '', mediaBase64: 'AAAA', mediaMimeType: 'audio/webm' },
        {
          apiKey: 'test-key',
          audioClientFactory: () =>
            ({
              interactions: { create: interactions404 },
              models: { generateContent: audioGenerateContent },
            }) as unknown as GoogleGenAI,
          clientFactory: () =>
            ({
              interactions: { create: interactions404 },
              models: { generateContent: extractGenerateContent },
            }) as unknown as GoogleGenAI,
        }
      );
      expect(audioGenerateContent).toHaveBeenCalledTimes(1);
      expect(extractGenerateContent).toHaveBeenCalledTimes(1);

      const imageGenerateContent = vi.fn().mockResolvedValue({ text: jsonText });
      await executeVeyloAiTask(
        'extract_crm',
        { text: '', mediaBase64: 'BBBB', mediaMimeType: 'image/png' },
        {
          apiKey: 'test-key',
          clientFactory: () =>
            ({
              interactions: { create: interactions404 },
              models: { generateContent: imageGenerateContent },
            }) as unknown as GoogleGenAI,
        }
      );
      expect(imageGenerateContent).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalled();
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain('AIzaSecretShouldNotAppear');
    } finally {
      errSpy.mockRestore();
      if (prev === undefined) delete process.env.GEMINI_MODEL;
      else process.env.GEMINI_MODEL = prev;
    }
  });

  it('maps upstream Gemini errors to specific scrubbed client error codes', () => {
    const authErr = toPublicAiError(Object.assign(new Error('API_KEY_INVALID AIzaSecret'), { status: 401 }));
    expect(authErr.code).toBe('AI_AUTH_ERROR');
    expect(authErr.retryable).toBe(false);
    expect(authErr.message).not.toContain('AIzaSecret');

    const modelErr = toPublicAiError(Object.assign(new Error('model gemini-foo NOT_FOUND'), { status: 404 }));
    expect(modelErr.code).toBe('AI_MODEL_UNAVAILABLE');
    expect(modelErr.message.toLowerCase()).not.toContain('gemini');

    const rateErr = toPublicAiError(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }));
    expect(rateErr.code).toBe('AI_CAPACITY_BUSY');
    expect(rateErr.retryable).toBe(true);

    const timeoutErr = toPublicAiError(Object.assign(new Error('DEADLINE_EXCEEDED'), { status: 504 }));
    expect(timeoutErr.code).toBe('AI_TIMEOUT');
    expect(timeoutErr.retryable).toBe(true);

    const transientErr = toPublicAiError(Object.assign(new Error('ECONNRESET'), { status: 503 }));
    expect(transientErr.code).toBe('AI_TRANSIENT_ERROR');
    expect(transientErr.retryable).toBe(true);
  });
});
