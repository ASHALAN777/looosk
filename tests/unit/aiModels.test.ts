import { beforeEach, describe, expect, it } from 'vitest';

const store = new Map<string, string>();
const mockStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, val: string) => store.set(key, String(val)),
  removeItem: (key: string) => store.delete(key),
  clear: () => store.clear(),
};

// @ts-ignore
globalThis.localStorage = mockStorage;
// @ts-ignore
globalThis.window = { localStorage: mockStorage };

import {
  AI_PROVIDER_PRESETS,
  clearCachedProviderModels,
  getActiveAiSelection,
  getCachedProviderModels,
  loadSelectedEndpointUrl,
  loadSelectedModelId,
  loadSelectedProvider,
  loadSelectedSpeechModelId,
  saveCustomModels,
  saveSelectedEndpointUrl,
  saveSelectedModelId,
  saveSelectedProvider,
  saveSelectedSpeechModelId,
  setCachedProviderModels,
  validateCustomModelInput,
} from '../../src/lib/aiModels';

describe('AI Provider Presets & Model Routing', () => {
  beforeEach(() => {
    store.clear();
    clearCachedProviderModels();
  });

  it('includes complete configuration for all 5 official providers', () => {
    expect(AI_PROVIDER_PRESETS.gemini).toBeDefined();
    expect(AI_PROVIDER_PRESETS.openai).toBeDefined();
    expect(AI_PROVIDER_PRESETS.groq).toBeDefined();
    expect(AI_PROVIDER_PRESETS.openrouter).toBeDefined();
    expect(AI_PROVIDER_PRESETS['custom-api']).toBeDefined();

    expect(AI_PROVIDER_PRESETS.gemini.defaultBaseUrl).toBe('https://generativelanguage.googleapis.com');
    expect(AI_PROVIDER_PRESETS.openai.defaultBaseUrl).toBe('https://api.openai.com/v1');
    expect(AI_PROVIDER_PRESETS.groq.defaultBaseUrl).toBe('https://api.groq.com/openai/v1');
    expect(AI_PROVIDER_PRESETS.openrouter.defaultBaseUrl).toBe('https://openrouter.ai/api/v1');

    // Built-in presets presence
    expect(AI_PROVIDER_PRESETS.gemini.builtInGeneralModels.length).toBeGreaterThanOrEqual(2);
    expect(AI_PROVIDER_PRESETS.gemini.builtInSpeechModels.length).toBeGreaterThanOrEqual(1);
    expect(AI_PROVIDER_PRESETS.openai.builtInGeneralModels.some((m) => m.modelId === 'gpt-4o-mini')).toBe(true);
    expect(AI_PROVIDER_PRESETS.openai.builtInSpeechModels.some((m) => m.modelId === 'whisper-1')).toBe(true);
    expect(AI_PROVIDER_PRESETS.groq.builtInGeneralModels.some((m) => m.modelId.includes('llama-3.3'))).toBe(true);
    expect(AI_PROVIDER_PRESETS.groq.builtInSpeechModels.some((m) => m.modelId.includes('whisper'))).toBe(true);
  });

  it('manages volatile session memory cache per provider without localStorage persistence', () => {
    expect(getCachedProviderModels('openai')).toBeNull();

    setCachedProviderModels('openai', {
      generalModels: [
        {
          id: 'live_openai_gpt-4o',
          label: 'GPT-4o',
          modelId: 'gpt-4o',
          provider: 'custom-api',
          capability: 'general',
          endpointUrl: 'https://api.openai.com/v1',
        },
      ],
      speechModels: [
        {
          id: 'live_openai_whisper-1',
          label: 'Whisper 1',
          modelId: 'whisper-1',
          provider: 'custom-api',
          capability: 'speech',
          endpointUrl: 'https://api.openai.com/v1',
        },
      ],
      recommendedGeneralId: 'live_openai_gpt-4o',
      recommendedSpeechId: 'live_openai_whisper-1',
      fetchedAt: Date.now(),
    });

    const cached = getCachedProviderModels('openai');
    expect(cached).not.toBeNull();
    expect(cached?.generalModels.length).toBe(1);
    expect(cached?.speechModels.length).toBe(1);

    // Verify localStorage has no cached models
    expect(mockStorage.getItem('kestrel_session_models_cache')).toBeNull();

    clearCachedProviderModels('openai');
    expect(getCachedProviderModels('openai')).toBeNull();
  });

  it('persists selected provider and endpoint URL', () => {
    expect(loadSelectedProvider()).toBe('gemini');

    saveSelectedProvider('groq');
    expect(loadSelectedProvider()).toBe('groq');

    saveSelectedEndpointUrl('https://my-llm.custom.org/v1');
    expect(loadSelectedEndpointUrl()).toBe('https://my-llm.custom.org/v1');
  });

  it('resolves active AI selection correctly based on selected provider and custom models', () => {
    // Default Gemini
    saveSelectedProvider('gemini');
    let routing = getActiveAiSelection();
    expect(routing.provider).toBe('gemini');
    expect(routing.modelId).toBe('gemini-4-hydrogen');
    expect(routing.speechProvider).toBe('gemini');
    expect(routing.speechModelId).toBe('gemini-3.5-transcribe');

    // Switch to OpenAI
    saveSelectedProvider('openai');
    saveSelectedModelId('preset_openai_gpt4o_mini');
    saveSelectedSpeechModelId('preset_openai_whisper1');

    routing = getActiveAiSelection();
    expect(routing.provider).toBe('custom-api');
    expect(routing.modelId).toBe('gpt-4o-mini');
    expect(routing.endpointUrl).toBe('https://api.openai.com/v1');
    expect(routing.speechProvider).toBe('custom-api');
    expect(routing.speechModelId).toBe('whisper-1');
    expect(routing.speechEndpointUrl).toBe('https://api.openai.com/v1');

    // Switch to Groq
    saveSelectedProvider('groq');
    saveSelectedModelId('preset_groq_llama33_70b');
    saveSelectedSpeechModelId('preset_groq_whisper_large');

    routing = getActiveAiSelection();
    expect(routing.provider).toBe('custom-api');
    expect(routing.modelId).toBe('llama-3.3-70b-versatile');
    expect(routing.endpointUrl).toBe('https://api.groq.com/openai/v1');
    expect(routing.speechProvider).toBe('custom-api');
    expect(routing.speechModelId).toBe('whisper-large-v3');
  });

  it('validates custom manual model input and rejects invalid schemas', () => {
    const invalidShortName = validateCustomModelInput({
      label: 'A',
      modelId: 'test-model',
      provider: 'custom-api',
    });
    expect(invalidShortName.ok).toBe(false);

    const invalidDeprecatedGemini = validateCustomModelInput({
      label: 'Old Flash',
      modelId: 'gemini-1.5-flash',
      provider: 'gemini',
    });
    expect(invalidDeprecatedGemini.ok).toBe(false);

    const validCustom = validateCustomModelInput({
      label: 'DeepSeek R1',
      modelId: 'deepseek-r1-distill',
      provider: 'custom-api',
      endpointUrl: 'https://api.deepseek.com/v1',
    });
    expect(validCustom.ok).toBe(true);
  });
});
