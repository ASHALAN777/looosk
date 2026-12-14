import { getByokApiKey } from './byokKeyMemory';

export type AiModelProvider = 'gemini' | 'custom-api';
export type AiModelCapability = 'general' | 'speech';
export type AiProviderPresetId = 'gemini' | 'openai' | 'groq' | 'openrouter' | 'custom-api';

export interface AiChatModelConfig {
  id: string;
  label: string;
  modelId: string;
  provider: AiModelProvider;
  capability?: AiModelCapability;
  endpointUrl?: string;
  systemPrompt?: string;
  isBuiltIn?: boolean;
}

export interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ActiveAiRoutingPayload {
  provider: AiModelProvider;
  modelId: string;
  endpointUrl?: string;
  systemPrompt?: string;
  speechProvider: AiModelProvider;
  speechModelId: string;
  speechEndpointUrl?: string;
}

export interface AiProviderPreset {
  id: AiProviderPresetId;
  label: string;
  defaultBaseUrl: string;
  keyPlaceholder: string;
  keyMinLength: number;
  isCustomEndpoint: boolean;
  recommendedGeneralId: string;
  recommendedSpeechId: string;
  builtInGeneralModels: AiChatModelConfig[];
  builtInSpeechModels: AiChatModelConfig[];
}

export const CUSTOM_AI_MODELS_STORAGE_KEY = 'kestrel_custom_ai_models';
export const SELECTED_AI_MODEL_STORAGE_KEY = 'kestrel_selected_ai_model_id';
export const SELECTED_SPEECH_MODEL_STORAGE_KEY = 'kestrel_selected_speech_ai_model_id';
export const SELECTED_AI_PROVIDER_STORAGE_KEY = 'kestrel_selected_ai_provider';
export const SELECTED_AI_ENDPOINT_STORAGE_KEY = 'kestrel_selected_ai_endpoint_url';

export const BUILT_IN_AI_MODELS: AiChatModelConfig[] = [
  {
    id: 'builtin_gemini_hydrogen',
    label: 'Gemini 4 Hydrogen (Default)',
    modelId: 'gemini-4-hydrogen',
    provider: 'gemini',
    capability: 'general',
    systemPrompt:
      'You are Veylo CRM Copilot, an experienced small-business revenue and sales operations advisor. Give crisp, actionable answers grounded in provided CRM context.',
    isBuiltIn: true,
  },
  {
    id: 'builtin_gemini_flash_lite',
    label: 'Gemini 3.1 Flash Lite',
    modelId: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    capability: 'general',
    systemPrompt:
      'You are Veylo CRM Copilot. Keep answers concise, accurate, and ready for fast daily sales execution.',
    isBuiltIn: true,
  },
];

export const BUILT_IN_SPEECH_MODELS: AiChatModelConfig[] = [
  {
    id: 'builtin_gemini_transcribe',
    label: 'Gemini 3.5 Transcribe (Speech-to-Text)',
    modelId: 'gemini-3.5-transcribe',
    provider: 'gemini',
    capability: 'speech',
    isBuiltIn: true,
  },
];

export const AI_PROVIDER_PRESETS: Record<AiProviderPresetId, AiProviderPreset> = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keyPlaceholder: 'Paste Google AI Studio API key (AIza...)',
    keyMinLength: 20,
    isCustomEndpoint: false,
    recommendedGeneralId: 'builtin_gemini_hydrogen',
    recommendedSpeechId: 'builtin_gemini_transcribe',
    builtInGeneralModels: [
      {
        id: 'builtin_gemini_hydrogen',
        label: 'Gemini 4 Hydrogen (Recommended)',
        modelId: 'gemini-4-hydrogen',
        provider: 'gemini',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'builtin_gemini_flash_lite',
        label: 'Gemini 3.1 Flash Lite',
        modelId: 'gemini-3.1-flash-lite',
        provider: 'gemini',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'builtin_gemini_2_5_flash',
        label: 'Gemini 2.5 Flash',
        modelId: 'gemini-2.5-flash',
        provider: 'gemini',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'builtin_gemini_2_5_pro',
        label: 'Gemini 2.5 Pro',
        modelId: 'gemini-2.5-pro',
        provider: 'gemini',
        capability: 'general',
        isBuiltIn: true,
      },
    ],
    builtInSpeechModels: [
      {
        id: 'builtin_gemini_transcribe',
        label: 'Gemini 3.5 Transcribe (Recommended)',
        modelId: 'gemini-3.5-transcribe',
        provider: 'gemini',
        capability: 'speech',
        isBuiltIn: true,
      },
      {
        id: 'builtin_gemini_2_5_flash_speech',
        label: 'Gemini 2.5 Flash (Audio)',
        modelId: 'gemini-2.5-flash',
        provider: 'gemini',
        capability: 'speech',
        isBuiltIn: true,
      },
    ],
  },
  openai: {
    id: 'openai',
    label: 'OpenAI (ChatGPT)',
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyPlaceholder: 'Paste OpenAI API key (sk-...)',
    keyMinLength: 20,
    isCustomEndpoint: false,
    recommendedGeneralId: 'preset_openai_gpt4o_mini',
    recommendedSpeechId: 'preset_openai_whisper1',
    builtInGeneralModels: [
      {
        id: 'preset_openai_gpt4o_mini',
        label: 'GPT-4o Mini (Fast & Efficient — Recommended)',
        modelId: 'gpt-4o-mini',
        provider: 'custom-api',
        endpointUrl: 'https://api.openai.com/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_openai_gpt4o',
        label: 'GPT-4o (Flagship Omni)',
        modelId: 'gpt-4o',
        provider: 'custom-api',
        endpointUrl: 'https://api.openai.com/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_openai_o3_mini',
        label: 'o3-mini (High Reasoning)',
        modelId: 'o3-mini',
        provider: 'custom-api',
        endpointUrl: 'https://api.openai.com/v1',
        capability: 'general',
        isBuiltIn: true,
      },
    ],
    builtInSpeechModels: [
      {
        id: 'preset_openai_whisper1',
        label: 'Whisper-1 (Recommended)',
        modelId: 'whisper-1',
        provider: 'custom-api',
        endpointUrl: 'https://api.openai.com/v1',
        capability: 'speech',
        isBuiltIn: true,
      },
    ],
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    keyPlaceholder: 'Paste Groq API key (gsk_...)',
    keyMinLength: 20,
    isCustomEndpoint: false,
    recommendedGeneralId: 'preset_groq_llama33_70b',
    recommendedSpeechId: 'preset_groq_whisper_large',
    builtInGeneralModels: [
      {
        id: 'preset_groq_llama33_70b',
        label: 'Llama 3.3 70B Versatile (Recommended)',
        modelId: 'llama-3.3-70b-versatile',
        provider: 'custom-api',
        endpointUrl: 'https://api.groq.com/openai/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_groq_llama31_8b',
        label: 'Llama 3.1 8B Instant (Ultra-Fast)',
        modelId: 'llama-3.1-8b-instant',
        provider: 'custom-api',
        endpointUrl: 'https://api.groq.com/openai/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_groq_mixtral8x7b',
        label: 'Mixtral 8x7B 32k',
        modelId: 'mixtral-8x7b-32768',
        provider: 'custom-api',
        endpointUrl: 'https://api.groq.com/openai/v1',
        capability: 'general',
        isBuiltIn: true,
      },
    ],
    builtInSpeechModels: [
      {
        id: 'preset_groq_whisper_large',
        label: 'Whisper Large v3 (Recommended)',
        modelId: 'whisper-large-v3',
        provider: 'custom-api',
        endpointUrl: 'https://api.groq.com/openai/v1',
        capability: 'speech',
        isBuiltIn: true,
      },
      {
        id: 'preset_groq_whisper_turbo',
        label: 'Whisper Large v3 Turbo',
        modelId: 'whisper-large-v3-turbo',
        provider: 'custom-api',
        endpointUrl: 'https://api.groq.com/openai/v1',
        capability: 'speech',
        isBuiltIn: true,
      },
    ],
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyPlaceholder: 'Paste OpenRouter API key (sk-or-...)',
    keyMinLength: 20,
    isCustomEndpoint: false,
    recommendedGeneralId: 'preset_openrouter_gemini_flash',
    recommendedSpeechId: 'preset_openrouter_whisper_large',
    builtInGeneralModels: [
      {
        id: 'preset_openrouter_gemini_flash',
        label: 'Google: Gemini 2.5 Flash (Recommended)',
        modelId: 'google/gemini-2.5-flash',
        provider: 'custom-api',
        endpointUrl: 'https://openrouter.ai/api/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_openrouter_gpt4o_mini',
        label: 'OpenAI: GPT-4o-mini',
        modelId: 'openai/gpt-4o-mini',
        provider: 'custom-api',
        endpointUrl: 'https://openrouter.ai/api/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_openrouter_claude35_haiku',
        label: 'Anthropic: Claude 3.5 Haiku',
        modelId: 'anthropic/claude-3.5-haiku',
        provider: 'custom-api',
        endpointUrl: 'https://openrouter.ai/api/v1',
        capability: 'general',
        isBuiltIn: true,
      },
      {
        id: 'preset_openrouter_llama33_70b',
        label: 'Meta: Llama 3.3 70B Instruct',
        modelId: 'meta-llama/llama-3.3-70b-instruct',
        provider: 'custom-api',
        endpointUrl: 'https://openrouter.ai/api/v1',
        capability: 'general',
        isBuiltIn: true,
      },
    ],
    builtInSpeechModels: [
      {
        id: 'preset_openrouter_whisper_large',
        label: 'OpenAI: Whisper Large v3 (Recommended)',
        modelId: 'openai/whisper-large-v3',
        provider: 'custom-api',
        endpointUrl: 'https://openrouter.ai/api/v1',
        capability: 'speech',
        isBuiltIn: true,
      },
    ],
  },
  'custom-api': {
    id: 'custom-api',
    label: 'Custom OpenAI-Compatible',
    defaultBaseUrl: '',
    keyPlaceholder: 'Paste custom API key...',
    keyMinLength: 10,
    isCustomEndpoint: true,
    recommendedGeneralId: 'preset_custom_gpt4o_mini',
    recommendedSpeechId: 'preset_custom_whisper1',
    builtInGeneralModels: [
      {
        id: 'preset_custom_gpt4o_mini',
        label: 'gpt-4o-mini',
        modelId: 'gpt-4o-mini',
        provider: 'custom-api',
        capability: 'general',
        isBuiltIn: true,
      },
    ],
    builtInSpeechModels: [
      {
        id: 'preset_custom_whisper1',
        label: 'whisper-1',
        modelId: 'whisper-1',
        provider: 'custom-api',
        capability: 'speech',
        isBuiltIn: true,
      },
    ],
  },
};

export const DEPRECATED_GEMINI_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-1.5-flash-8b',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
  'gemini-2.0-flash-lite',
]);

export interface CachedProviderModels {
  generalModels: AiChatModelConfig[];
  speechModels: AiChatModelConfig[];
  recommendedGeneralId?: string;
  recommendedSpeechId?: string;
  fetchedAt: number;
}

// Strictly volatile session memory cache for fetched live provider models
const sessionProviderModelsCache = new Map<AiProviderPresetId, CachedProviderModels>();

export function getCachedProviderModels(
  providerId: AiProviderPresetId
): CachedProviderModels | null {
  return sessionProviderModelsCache.get(providerId) ?? null;
}

export function setCachedProviderModels(
  providerId: AiProviderPresetId,
  data: CachedProviderModels
): void {
  sessionProviderModelsCache.set(providerId, data);
}

export function clearCachedProviderModels(providerId?: AiProviderPresetId): void {
  if (providerId) {
    sessionProviderModelsCache.delete(providerId);
  } else {
    sessionProviderModelsCache.clear();
  }
}

export function validateCustomModelInput(input: {
  label: string;
  modelId: string;
  provider: AiModelProvider;
  capability?: AiModelCapability;
  endpointUrl?: string;
  systemPrompt?: string;
}): { ok: true; model: AiChatModelConfig } | { ok: false; error: string } {
  const label = input.label.trim().slice(0, 60);
  const modelId = input.modelId.trim().slice(0, 120);
  const provider: AiModelProvider = input.provider === 'custom-api' ? 'custom-api' : 'gemini';
  const capability: AiModelCapability = input.capability === 'speech' ? 'speech' : 'general';
  const endpointUrl = (input.endpointUrl || '').trim().slice(0, 300);
  const systemPrompt = (input.systemPrompt || '').trim().slice(0, 1000);

  if (!label || label.length < 2) {
    return { ok: false, error: 'Please enter a display name (at least 2 characters).' };
  }
  if (!modelId || !/^[A-Za-z0-9._:/-]{2,120}$/.test(modelId)) {
    return {
      ok: false,
      error: 'Model ID must be 2–120 characters (letters, numbers, ".", "_", "-", ":", or "/").',
    };
  }
  if (provider === 'gemini' && DEPRECATED_GEMINI_MODELS.has(modelId.toLowerCase())) {
    return {
      ok: false,
      error: `"${modelId}" is deprecated. Use an active model such as "gemini-4-hydrogen" or "gemini-3.1-flash-lite".`,
    };
  }
  if (endpointUrl) {
    if (provider !== 'custom-api') {
      return {
        ok: false,
        error: 'Custom endpoint URL applies only to Custom OpenAI-Compatible API models.',
      };
    }
    try {
      const parsed = new URL(endpointUrl);
      if (parsed.protocol !== 'https:') {
        return {
          ok: false,
          error: 'Custom endpoint URL must start with https://',
        };
      }
      if (parsed.username || parsed.password) {
        return {
          ok: false,
          error: 'Do not embed credentials in the endpoint URL. Use Settings -> Secrets for API keys.',
        };
      }
    } catch {
      return { ok: false, error: 'Please enter a valid HTTPS endpoint URL.' };
    }
  }

  return {
    ok: true,
    model: {
      id: `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      modelId,
      provider,
      capability,
      ...(endpointUrl ? { endpointUrl } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      isBuiltIn: false,
    },
  };
}

export function loadSavedCustomModels(options?: { isDemoMode?: boolean }): AiChatModelConfig[] {
  if (typeof window === 'undefined' || options?.isDemoMode) return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_AI_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (m): m is AiChatModelConfig =>
          Boolean(m) &&
          typeof m.id === 'string' &&
          typeof m.label === 'string' &&
          typeof m.modelId === 'string' &&
          (m.provider === 'gemini' || m.provider === 'custom-api')
      )
      .slice(0, 25)
      .map((m) => ({
        id: m.id,
        label: m.label.slice(0, 60),
        modelId: m.modelId.slice(0, 120),
        provider: m.provider,
        capability: m.capability === 'speech' ? 'speech' : 'general',
        endpointUrl: typeof m.endpointUrl === 'string' ? m.endpointUrl.slice(0, 300) : undefined,
        systemPrompt: typeof m.systemPrompt === 'string' ? m.systemPrompt.slice(0, 1000) : undefined,
        isBuiltIn: false,
      }));
  } catch {
    return [];
  }
}

export function saveCustomModels(
  models: AiChatModelConfig[],
  options?: { isDemoMode?: boolean }
): void {
  if (typeof window === 'undefined' || options?.isDemoMode) return;
  try {
    const customOnly = models.filter((m) => !m.isBuiltIn).slice(0, 25);
    window.localStorage.setItem(CUSTOM_AI_MODELS_STORAGE_KEY, JSON.stringify(customOnly));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadSelectedProvider(options?: { isDemoMode?: boolean }): AiProviderPresetId {
  if (typeof window === 'undefined' || options?.isDemoMode) return 'gemini';
  try {
    const val = window.localStorage.getItem(SELECTED_AI_PROVIDER_STORAGE_KEY);
    if (val && (val === 'gemini' || val === 'openai' || val === 'groq' || val === 'openrouter' || val === 'custom-api')) {
      return val;
    }
    return 'gemini';
  } catch {
    return 'gemini';
  }
}

export function saveSelectedProvider(
  providerId: AiProviderPresetId,
  options?: { isDemoMode?: boolean }
): void {
  if (typeof window === 'undefined' || options?.isDemoMode) return;
  try {
    window.localStorage.setItem(SELECTED_AI_PROVIDER_STORAGE_KEY, providerId);
  } catch {
    // Ignore storage errors
  }
}

export function loadSelectedEndpointUrl(options?: { isDemoMode?: boolean }): string {
  if (typeof window === 'undefined' || options?.isDemoMode) return '';
  try {
    return window.localStorage.getItem(SELECTED_AI_ENDPOINT_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function saveSelectedEndpointUrl(
  url: string,
  options?: { isDemoMode?: boolean }
): void {
  if (typeof window === 'undefined' || options?.isDemoMode) return;
  try {
    window.localStorage.setItem(SELECTED_AI_ENDPOINT_STORAGE_KEY, url);
  } catch {
    // Ignore storage errors
  }
}

export function loadSelectedModelId(options?: { isDemoMode?: boolean }): string {
  if (typeof window === 'undefined' || options?.isDemoMode) return BUILT_IN_AI_MODELS[0].id;
  try {
    return window.localStorage.getItem(SELECTED_AI_MODEL_STORAGE_KEY) || BUILT_IN_AI_MODELS[0].id;
  } catch {
    return BUILT_IN_AI_MODELS[0].id;
  }
}

export function saveSelectedModelId(
  modelConfigId: string,
  options?: { isDemoMode?: boolean }
): void {
  if (typeof window === 'undefined' || options?.isDemoMode) return;
  try {
    window.localStorage.setItem(SELECTED_AI_MODEL_STORAGE_KEY, modelConfigId);
  } catch {
    // Ignore storage errors
  }
}

export function loadSelectedSpeechModelId(options?: { isDemoMode?: boolean }): string {
  if (typeof window === 'undefined' || options?.isDemoMode) return BUILT_IN_SPEECH_MODELS[0].id;
  try {
    return (
      window.localStorage.getItem(SELECTED_SPEECH_MODEL_STORAGE_KEY) ||
      BUILT_IN_SPEECH_MODELS[0].id
    );
  } catch {
    return BUILT_IN_SPEECH_MODELS[0].id;
  }
}

export function saveSelectedSpeechModelId(
  modelConfigId: string,
  options?: { isDemoMode?: boolean }
): void {
  if (typeof window === 'undefined' || options?.isDemoMode) return;
  try {
    window.localStorage.setItem(SELECTED_SPEECH_MODEL_STORAGE_KEY, modelConfigId);
  } catch {
    // Ignore storage errors
  }
}

export async function fetchLiveProviderModels(params: {
  provider: AiProviderPresetId;
  endpointUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  generalModels: AiChatModelConfig[];
  speechModels: AiChatModelConfig[];
  recommendedGeneralId?: string;
  recommendedSpeechId?: string;
  count?: number;
  error?: string;
}> {
  const { provider, endpointUrl, apiKey, signal } = params;
  const effectiveKey = (apiKey || getByokApiKey()).trim();

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (effectiveKey) {
      headers['X-BYOK-API-Key'] = effectiveKey;
    }

    const res = await fetch('/api/ai/models', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider,
        endpointUrl: endpointUrl?.trim() || undefined,
      }),
      signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        generalModels: [],
        speechModels: [],
        error: data.error || `Failed to fetch models for ${provider} (HTTP ${res.status}).`,
      };
    }

    const generalModels: AiChatModelConfig[] = (data.generalModels || []).map((m: any) => ({
      id: m.id || `live_${provider}_${m.modelId}`,
      label: m.label || m.modelId,
      modelId: m.modelId,
      provider: provider === 'gemini' ? 'gemini' : 'custom-api',
      capability: 'general',
      endpointUrl:
        provider === 'custom-api'
          ? endpointUrl || undefined
          : AI_PROVIDER_PRESETS[provider]?.defaultBaseUrl,
      isBuiltIn: false,
    }));

    const speechModels: AiChatModelConfig[] = (data.speechModels || []).map((m: any) => ({
      id: m.id || `live_${provider}_${m.modelId}`,
      label: m.label || m.modelId,
      modelId: m.modelId,
      provider: provider === 'gemini' ? 'gemini' : 'custom-api',
      capability: 'speech',
      endpointUrl:
        provider === 'custom-api'
          ? endpointUrl || undefined
          : AI_PROVIDER_PRESETS[provider]?.defaultBaseUrl,
      isBuiltIn: false,
    }));

    // Cache in session memory
    setCachedProviderModels(provider, {
      generalModels,
      speechModels,
      recommendedGeneralId: data.recommendedGeneralId,
      recommendedSpeechId: data.recommendedSpeechId,
      fetchedAt: Date.now(),
    });

    return {
      ok: true,
      generalModels,
      speechModels,
      recommendedGeneralId: data.recommendedGeneralId,
      recommendedSpeechId: data.recommendedSpeechId,
      count: data.count,
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { ok: false, generalModels: [], speechModels: [], error: 'Fetch request aborted.' };
    }
    return {
      ok: false,
      generalModels: [],
      speechModels: [],
      error: err?.message || 'Network error while fetching models.',
    };
  }
}

export function getActiveAiSelection(options?: { isDemoMode?: boolean }): ActiveAiRoutingPayload {
  const selectedProvider = loadSelectedProvider(options);
  const providerPreset = AI_PROVIDER_PRESETS[selectedProvider] || AI_PROVIDER_PRESETS.gemini;
  const customModels = loadSavedCustomModels(options);
  const cached = getCachedProviderModels(selectedProvider);

  // General pool: presets + session live models + user custom models
  const generalPool: AiChatModelConfig[] = [
    ...providerPreset.builtInGeneralModels,
    ...(cached?.generalModels || []),
    ...customModels.filter((m) => m.capability !== 'speech'),
  ];

  // Speech pool: presets + session live speech models + user custom models
  const speechPool: AiChatModelConfig[] = [
    ...providerPreset.builtInSpeechModels,
    ...(cached?.speechModels || []),
    ...customModels.filter((m) => m.capability === 'speech'),
  ];

  const selectedGeneralId = loadSelectedModelId(options);
  const selectedSpeechId = loadSelectedSpeechModelId(options);

  const selectedGeneral =
    generalPool.find((m) => m.id === selectedGeneralId || m.modelId === selectedGeneralId) ||
    generalPool[0] ||
    BUILT_IN_AI_MODELS[0];

  const selectedSpeech =
    speechPool.find((m) => m.id === selectedSpeechId || m.modelId === selectedSpeechId) ||
    speechPool[0] ||
    BUILT_IN_SPEECH_MODELS[0];

  const customEndpoint = loadSelectedEndpointUrl(options);
  const effectiveGeneralEndpoint =
    selectedGeneral.endpointUrl ||
    (selectedGeneral.provider === 'custom-api'
      ? customEndpoint || providerPreset.defaultBaseUrl || undefined
      : undefined);

  const effectiveSpeechEndpoint =
    selectedSpeech.endpointUrl ||
    (selectedSpeech.provider === 'custom-api'
      ? customEndpoint || providerPreset.defaultBaseUrl || undefined
      : undefined);

  return {
    provider: selectedGeneral.provider,
    modelId: selectedGeneral.modelId,
    endpointUrl: effectiveGeneralEndpoint,
    systemPrompt: selectedGeneral.systemPrompt,
    speechProvider: selectedSpeech.provider,
    speechModelId: selectedSpeech.modelId,
    speechEndpointUrl: effectiveSpeechEndpoint,
  };
}
