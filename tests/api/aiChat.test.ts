import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../../server';
import { validateCustomModelInput } from '../../src/lib/aiModels';
import { validateExternalAiEndpoint } from '../../src/lib/aiChatService';

describe('AI Chat Models, Speech-to-Text & Universal Custom Model Proxy API', () => {
  it('validates custom model input and blocks deprecated Gemini model names', () => {
    const deprecated = validateCustomModelInput({
      label: 'Old Gemini',
      modelId: 'gemini-1.5-flash',
      provider: 'gemini',
    });
    expect(deprecated.ok).toBe(false);

    const httpEndpoint = validateCustomModelInput({
      label: 'Insecure Local Model',
      modelId: 'llama3',
      provider: 'custom-api',
      endpointUrl: 'http://localhost:11434/v1',
    });
    expect(httpEndpoint.ok).toBe(false);

    const validCustom = validateCustomModelInput({
      label: 'Groq Llama 3.3',
      modelId: 'llama-3.3-70b-versatile',
      provider: 'custom-api',
      capability: 'general',
      endpointUrl: 'https://api.groq.com/openai/v1',
      systemPrompt: 'Keep answers crisp.',
    });
    expect(validCustom.ok).toBe(true);
    if (validCustom.ok) {
      expect(validCustom.model.modelId).toBe('llama-3.3-70b-versatile');
      expect(validCustom.model.endpointUrl).toBe('https://api.groq.com/openai/v1');
      expect(validCustom.model.capability).toBe('general');
    }

    const validSpeech = validateCustomModelInput({
      label: 'Groq Whisper',
      modelId: 'whisper-large-v3',
      provider: 'custom-api',
      capability: 'speech',
      endpointUrl: 'https://api.groq.com/openai/v1',
    });
    expect(validSpeech.ok).toBe(true);
    if (validSpeech.ok) {
      expect(validSpeech.model.capability).toBe('speech');
    }
  });

  it('rejects private, loopback, metadata, and non-HTTPS URLs at SSRF boundary', () => {
    const unsafeUrls = [
      'http://api.openai.com/v1',
      'https://127.0.0.1/v1',
      'https://localhost/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.12/v1',
      'https://172.16.5.4/v1',
      'https://192.168.1.50/v1',
      'https://metadata.google.internal/computeMetadata/v1',
      'https://user:pass@api.openai.com/v1',
    ];

    for (const url of unsafeUrls) {
      expect(() => validateExternalAiEndpoint(url)).toThrow();
    }

    expect(validateExternalAiEndpoint('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/chat/completions'
    );
    expect(
      validateExternalAiEndpoint('https://api.groq.com/openai/v1/chat/completions', '/audio/transcriptions')
    ).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
  });

  it('GET /api/ai/models reports built-in general & speech models without leaking secrets', async () => {
    const app = await createApp({
      enableVite: false,
      aiChat: {
        geminiApiKey: 'test-gemini-key',
        customApiKey: 'sk-secret-do-not-expose',
        customApiUrl: 'https://api.openai.com/v1',
      },
    });

    const res = await request(app).get('/api/ai/models').expect(200);
    expect(res.body.geminiConfigured).toBe(true);
    expect(res.body.customApiConfigured).toBe(true);
    expect(res.body.customApiHasDefaultUrl).toBe(true);
    expect(Array.isArray(res.body.builtInModels)).toBe(true);
    expect(res.body.builtInModels[0].modelId).toBe('gemini-4-hydrogen');
    expect(res.body.builtInSpeechModels[0].modelId).toBe('gemini-3.5-transcribe');
    expect(JSON.stringify(res.body)).not.toContain('sk-secret-do-not-expose');
    expect(JSON.stringify(res.body)).not.toContain('test-gemini-key');
  });

  it('POST /api/ai/chat routes Gemini requests through @google/genai client with CRM context', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: 'Focus on your top 3 Proposal-stage deals first.',
      usageMetadata: { totalTokenCount: 42 },
    });

    const app = await createApp({
      enableVite: false,
      aiChat: {
        geminiApiKey: 'test-gemini-key',
        geminiClientFactory: () =>
          ({
            models: { generateContent },
          }) as unknown as GoogleGenAI,
      },
    });

    const res = await request(app)
      .post('/api/ai/chat')
      .send({
        provider: 'gemini',
        modelId: 'gemini-4-hydrogen',
        crmContext: 'Open Deals: 5 ($32,000 USD)',
        messages: [{ role: 'user', content: 'What should I prioritize today?' }],
      })
      .expect(200);

    expect(res.body).toEqual({
      reply: 'Focus on your top 3 Proposal-stage deals first.',
      modelId: 'gemini-4-hydrogen',
      provider: 'gemini',
      usage: { totalTokens: 42 },
    });
    expect(generateContent).toHaveBeenCalledTimes(1);
    const callArg = generateContent.mock.calls[0][0];
    expect(callArg.model).toBe('gemini-4-hydrogen');
    expect(callArg.config.systemInstruction).toContain('Open Deals: 5 ($32,000 USD)');
  });

  it('routes custom OpenAI-compatible models across chat, paste extraction, speech-to-text, outreach, deal coach, quotes, and wrap-up', async () => {
    const mockFetch = vi.fn(async (url: string | URL) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/audio/transcriptions')) {
        return new Response(
          JSON.stringify({
            text: 'Spoke with Maya Lin at Harbor Roasters about a 14500 dollar portal.',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Harbor Roasters wholesale deal',
                  contact: {
                    firstName: 'Maya',
                    lastName: 'Lin',
                    email: 'maya@harborroasters.com',
                    phone: '',
                    jobTitle: 'VP Ops',
                    notes: 'Portal',
                  },
                  company: {
                    name: 'Harbor Roasters',
                    domain: 'harborroasters.com',
                    industry: 'Food',
                    city: 'Seattle',
                  },
                  deal: {
                    title: 'Harbor Roasters Portal',
                    value: 14500,
                    stage: 'Discovery',
                    priority: 'High',
                    notes: 'From voice memo',
                  },
                  task: { subject: 'Send proposal', body: 'Email PDF', daysFromToday: 1 },
                  subject: 'Proposal Follow-up',
                  body: 'Hi Maya, following up on our call.',
                  nextBestStep: 'Send PDF',
                  riskLevel: 'Low',
                  riskFactors: ['Timeline tight'],
                  recommendedActions: ['Confirm budget'],
                  title: 'Website Quote',
                  notes: 'Net 15',
                  taxRate: 0,
                  items: [{ description: 'Setup', quantity: 1, unitPrice: 2500 }],
                  tasksToComplete: [],
                  tasksToReschedule: [],
                  dealsToUpdate: [],
                  newTasks: [],
                }),
              },
            },
          ],
          usage: { total_tokens: 55 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const app = await createApp({
      enableVite: false,
      aiChat: {
        customApiKey: 'sk-custom-server-secret',
        customApiUrl: 'https://api.openai.com/v1',
        fetchImpl: mockFetch as unknown as typeof fetch,
      },
    });

    const customAiModel = {
      provider: 'custom-api',
      modelId: 'llama-3.3-70b-versatile',
      endpointUrl: 'https://api.groq.com/openai/v1',
      speechProvider: 'custom-api',
      speechModelId: 'whisper-large-v3',
      speechEndpointUrl: 'https://api.groq.com/openai/v1',
    };

    // 1) Voice Memo (Speech-to-Text + Extraction)
    const voiceExtractRes = await request(app)
      .post('/api/ai/extract-crm')
      .send({
        mediaBase64: Buffer.from('fake-audio-bytes').toString('base64'),
        mediaMimeType: 'audio/webm',
        stages: ['Discovery', 'Proposal'],
        aiModel: customAiModel,
      })
      .expect(200);
    expect(voiceExtractRes.body.contact.firstName).toBe('Maya');
    expect(voiceExtractRes.body.deal.value).toBe(14500);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.groq.com/openai/v1/audio/transcriptions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-custom-server-secret',
        }),
      })
    );

    // 2) Outreach Drafter
    const draftRes = await request(app)
      .post('/api/ai/draft-outreach')
      .send({
        channel: 'Email',
        contact: { firstName: 'Maya' },
        aiModel: customAiModel,
      })
      .expect(200);
    expect(draftRes.body.subject).toBe('Proposal Follow-up');

    // 3) Deal Coach
    const coachRes = await request(app)
      .post('/api/ai/deal-coach')
      .send({ deal: { title: 'Test' }, aiModel: customAiModel })
      .expect(200);
    expect(coachRes.body.riskLevel).toBe('Low');

    // 4) Quote Generator
    const quoteRes = await request(app)
      .post('/api/ai/generate-quote')
      .send({ prompt: 'Setup package $2500', aiModel: customAiModel })
      .expect(200);
    expect(quoteRes.body.items[0].unitPrice).toBe(2500);

    // 5) Daily Batch Wrap-Up
    const wrapRes = await request(app)
      .post('/api/ai/batch-wrapup')
      .send({ note: 'Called Maya today.', aiModel: customAiModel })
      .expect(200);
    expect(wrapRes.body.summary).toBe('Harbor Roasters wholesale deal');

    // 6) SSRF target blocked with 400 across structured routes too
    const ssrfRes = await request(app)
      .post('/api/ai/extract-crm')
      .send({
        text: 'Call note',
        aiModel: {
          provider: 'custom-api',
          modelId: 'llama-3.3-70b-versatile',
          endpointUrl: 'https://169.254.169.254/latest',
        },
      })
      .expect(400);
    expect(ssrfRes.body.error).toContain('private, loopback, or metadata');
  });

  it('enforces customer BYOK and returns 403 BYOK_REQUIRED when no server Gemini or Custom key is supplied', async () => {
    const app = await createApp({
      enableVite: false,
      aiChat: {
        geminiApiKey: '',
        customApiKey: '',
      },
    });

    const modelsRes = await request(app).get('/api/ai/models').expect(200);
    expect(modelsRes.body.byokRequired).toBe(true);
    expect(modelsRes.body.geminiConfigured).toBe(false);

    const chatRes = await request(app)
      .post('/api/ai/chat')
      .send({
        provider: 'gemini',
        modelId: 'gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'Hello' }],
      })
      .expect(403);
    expect(chatRes.body.code).toBe('BYOK_REQUIRED');

    const extractRes = await request(app)
      .post('/api/ai/extract-crm')
      .send({ text: 'Maya Lin at Harbor Roasters' })
      .expect(403);
    expect(extractRes.body.code).toBe('BYOK_REQUIRED');
  });

  it('accepts per-request X-BYOK-API-Key header and ignores process.env.GEMINI_API_KEY completely', async () => {
    const prevGeminiEnv = process.env.GEMINI_API_KEY;
    const prevSharedFlag = process.env.ALLOW_SHARED_PLATFORM_AI;
    process.env.GEMINI_API_KEY = 'server-gemini-should-be-ignored';
    process.env.ALLOW_SHARED_PLATFORM_AI = 'true';

    try {
      const seenKeys: string[] = [];
      const generateContent = vi.fn().mockResolvedValue({
        text: 'Reply using session RAM BYOK key.',
        usageMetadata: { totalTokenCount: 19 },
      });

      const app = await createApp({
        enableVite: false,
        aiChat: {
          geminiClientFactory: (apiKey: string) => {
            seenKeys.push(apiKey);
            return { models: { generateContent } } as unknown as GoogleGenAI;
          },
        },
      });

      const modelsRes = await request(app).get('/api/ai/models').expect(200);
      expect(modelsRes.body.geminiConfigured).toBe(false);
      expect(modelsRes.body.sharedPlatformKeyRemoved).toBe(true);

      // Without X-BYOK-API-Key header, server env GEMINI_API_KEY must NOT be used
      const blockedRes = await request(app)
        .post('/api/ai/chat')
        .send({
          provider: 'gemini',
          modelId: 'gemini-4-hydrogen',
          messages: [{ role: 'user', content: 'Hello' }],
        })
        .expect(403);
      expect(blockedRes.body.code).toBe('BYOK_REQUIRED');

      // With X-BYOK-API-Key header, request succeeds using strictly the caller's key
      const byokRes = await request(app)
        .post('/api/ai/chat')
        .set('X-BYOK-API-Key', 'user-ram-byok-key-123')
        .send({
          provider: 'gemini',
          modelId: 'gemini-4-hydrogen',
          messages: [{ role: 'user', content: 'Prioritize deals' }],
        })
        .expect(200);

      expect(byokRes.body.reply).toBe('Reply using session RAM BYOK key.');
      expect(seenKeys).toEqual(['user-ram-byok-key-123']);
    } finally {
      if (prevGeminiEnv === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiEnv;
      if (prevSharedFlag === undefined) delete process.env.ALLOW_SHARED_PLATFORM_AI;
      else process.env.ALLOW_SHARED_PLATFORM_AI = prevSharedFlag;
    }
  });
});

