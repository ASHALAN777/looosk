import { GoogleGenAI, Schema } from '@google/genai';
import dns from 'node:dns/promises';
import net from 'node:net';
import {
  ActiveAiRoutingPayload,
  AiModelProvider,
  BUILT_IN_AI_MODELS,
  BUILT_IN_SPEECH_MODELS,
  ChatTurnMessage,
  DEPRECATED_GEMINI_MODELS,
} from './aiModels.ts';
import { sanitizeAiPayload, sanitizeExternalText } from './sanitization.ts';

export interface AiChatRequestInput {
  provider?: AiModelProvider;
  modelId?: string;
  endpointUrl?: string;
  systemPrompt?: string;
  crmContext?: string;
  messages: ChatTurnMessage[];
}

export interface AiChatResult {
  reply: string;
  modelId: string;
  provider: AiModelProvider;
  usage?: {
    totalTokens?: number;
  };
}

export interface AiStructuredTaskInput<T> {
  prompt: string;
  jsonSchemaDescription: string;
  responseSchema: Schema;
  fallback: T;
  mediaBase64?: string;
  mediaMimeType?: string;
  aiModel?: Partial<ActiveAiRoutingPayload> | null;
}

export interface AiChatServiceOptions {
  geminiApiKey?: string;
  customApiKey?: string;
  customApiUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  dnsLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  geminiClientFactory?: (apiKey: string) => GoogleGenAI;
}

export class AiChatServiceError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'AiChatServiceError';
    this.status = status;
    this.code = code;
  }
}

function isPrivateOrLoopbackIPv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLoopbackIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (
    normalized.startsWith('fe80') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const mappedV4 = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mappedV4)) return isPrivateOrLoopbackIPv4(mappedV4);
  }
  return false;
}

export function validateExternalAiEndpoint(
  rawUrl: string,
  endpointSuffix: '/chat/completions' | '/audio/transcriptions' | '/models' = '/chat/completions'
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AiChatServiceError(400, 'Custom AI endpoint URL cannot be empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiChatServiceError(400, 'Custom AI endpoint URL is not a valid URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new AiChatServiceError(
      400,
      'Custom AI endpoint URL must use HTTPS (https://).'
    );
  }

  if (parsed.username || parsed.password) {
    throw new AiChatServiceError(
      400,
      'Custom AI endpoint URL must not contain embedded credentials.'
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new AiChatServiceError(400, 'Custom AI endpoint URL must include a hostname.');
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    /^\d+$/.test(host) ||
    !host.includes('.')
  ) {
    throw new AiChatServiceError(
      400,
      'Custom AI endpoint host is not allowed (must be a public HTTPS domain).'
    );
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4 && isPrivateOrLoopbackIPv4(host)) {
    throw new AiChatServiceError(
      400,
      'Custom AI endpoint cannot target private, loopback, or metadata IP addresses.'
    );
  }
  if (ipVersion === 6 && isPrivateOrLoopbackIPv6(host)) {
    throw new AiChatServiceError(
      400,
      'Custom AI endpoint cannot target private or loopback IPv6 addresses.'
    );
  }

  let normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith('/chat/completions')) {
    normalizedPath = normalizedPath.slice(0, -'/chat/completions'.length);
  } else if (normalizedPath.endsWith('/audio/transcriptions')) {
    normalizedPath = normalizedPath.slice(0, -'/audio/transcriptions'.length);
  } else if (normalizedPath.endsWith('/models')) {
    normalizedPath = normalizedPath.slice(0, -'/models'.length);
  }

  return `${parsed.origin}${normalizedPath}${endpointSuffix}`;
}

export async function validateExternalAiEndpointWithDns(
  rawUrl: string,
  endpointSuffix: '/chat/completions' | '/audio/transcriptions' | '/models' = '/chat/completions',
  dnsLookup: (host: string) => Promise<Array<{ address: string; family: number }>> = (host) =>
    dns.lookup(host, { all: true })
): Promise<string> {
  const safeUrl = validateExternalAiEndpoint(rawUrl, endpointSuffix);
  const parsed = new URL(safeUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host) === 0) {
    let resolved: Array<{ address: string; family: number }> = [];
    try {
      resolved = await dnsLookup(host);
    } catch {
      throw new AiChatServiceError(400, 'Custom AI endpoint host could not be resolved.');
    }
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new AiChatServiceError(400, 'Custom AI endpoint host could not be resolved.');
    }
    if (
      resolved.some((entry) => {
        const ver = net.isIP(entry.address);
        if (ver === 4) return isPrivateOrLoopbackIPv4(entry.address);
        if (ver === 6) return isPrivateOrLoopbackIPv6(entry.address);
        return true;
      })
    ) {
      throw new AiChatServiceError(
        400,
        'Custom AI endpoint host resolves to a restricted private IP address.'
      );
    }
  }
  return safeUrl;
}

function defaultGeminiClientFactory(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function sanitizeMessages(rawMessages: unknown): ChatTurnMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new AiChatServiceError(400, 'Please provide at least one chat message.');
  }
  const clean: ChatTurnMessage[] = [];
  for (const item of rawMessages.slice(-24)) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as { role?: unknown }).role === 'assistant' ? 'assistant' : 'user';
    const content =
      typeof (item as { content?: unknown }).content === 'string'
        ? (item as { content: string }).content.trim().slice(0, 8000)
        : '';
    if (content) {
      clean.push({ role, content });
    }
  }
  if (clean.length === 0 || !clean.some((m) => m.role === 'user')) {
    throw new AiChatServiceError(400, 'Chat history must include a non-empty user message.');
  }
  return clean;
}

function parseAiJsonPayload<T>(rawText: string | undefined, fallback: T): T {
  if (!rawText) return fallback;
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '');
  return JSON.parse(cleaned) as T;
}

function mapGeminiError(err: unknown): AiChatServiceError {
  if (err instanceof AiChatServiceError) return err;
  const message = err instanceof Error ? err.message : 'Gemini request failed.';
  const statusFromErr =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: number }).status)
      : NaN;

  if (
    statusFromErr === 400 ||
    statusFromErr === 403 ||
    /API_KEY_INVALID|PERMISSION_DENIED/i.test(message)
  ) {
    return new AiChatServiceError(
      statusFromErr === 403 ? 403 : 400,
      'Gemini API key was rejected. Please verify your BYOK API key.'
    );
  }
  if (statusFromErr === 404 || /NOT_FOUND/i.test(message)) {
    return new AiChatServiceError(
      404,
      'Selected Gemini model was not found or is unsupported. Try "gemini-4-hydrogen" or "gemini-3.1-flash-lite".'
    );
  }
  if (statusFromErr === 429 || /RESOURCE_EXHAUSTED/i.test(message)) {
    return new AiChatServiceError(
      429,
      'Gemini API quota reached. Retry shortly or switch to another BYOK API key.'
    );
  }
  return new AiChatServiceError(502, `Gemini request failed: ${message.slice(0, 240)}`);
}

async function callWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new AiChatServiceError(504, timeoutMessage)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getValidatedModelId(rawModelId: unknown, fallbackModelId: string): string {
  const modelId =
    typeof rawModelId === 'string' && rawModelId.trim()
      ? rawModelId.trim().slice(0, 120)
      : fallbackModelId;
  if (!/^[A-Za-z0-9._:/-]{2,120}$/.test(modelId)) {
    throw new AiChatServiceError(400, 'Invalid AI model ID format.');
  }
  return modelId;
}

function requireGeminiClient(options: AiChatServiceOptions): GoogleGenAI {
  const geminiKey = (options.geminiApiKey ?? '').trim();

  if (!geminiKey || geminiKey === 'MY_GEMINI_API_KEY') {
    throw new AiChatServiceError(
      403,
      'AI features require your own Bring-Your-Own-Key (BYOK) API key in browser RAM. Server Gemini keys are disabled.',
      'BYOK_REQUIRED'
    );
  }
  const factory = options.geminiClientFactory ?? defaultGeminiClientFactory;
  return factory(geminiKey);
}

export async function requireCustomApiCredentials(
  overrideEndpointUrl: string | undefined,
  suffix: '/chat/completions' | '/audio/transcriptions' | '/models',
  options: AiChatServiceOptions
): Promise<{ targetUrl: string; customApiKey: string }> {
  const rawEndpoint =
    typeof overrideEndpointUrl === 'string' && overrideEndpointUrl.trim()
      ? overrideEndpointUrl.trim()
      : (options.customApiUrl ?? process.env.CUSTOM_AI_API_URL ?? '').trim();

  if (!rawEndpoint) {
    throw new AiChatServiceError(
      403,
      'Custom AI endpoint URL requires your own BYOK AI configuration.',
      'BYOK_REQUIRED'
    );
  }

  const targetUrl = options.fetchImpl && !options.dnsLookup
    ? validateExternalAiEndpoint(rawEndpoint, suffix)
    : await validateExternalAiEndpointWithDns(rawEndpoint, suffix, options.dnsLookup);
  const customApiKey = (options.customApiKey ?? process.env.CUSTOM_AI_API_KEY ?? '').trim();
  if (!customApiKey) {
    throw new AiChatServiceError(
      403,
      'Custom AI API key requires your own BYOK AI configuration.',
      'BYOK_REQUIRED'
    );
  }
  return { targetUrl, customApiKey };
}

function extractUpstreamErrorMessage(rawText: string, status: number): string {
  let parsedJson: Record<string, unknown> | null = null;
  try {
    parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
  } catch {
    parsedJson = null;
  }
  const errObj =
    parsedJson && typeof parsedJson.error === 'object' && parsedJson.error
      ? (parsedJson.error as { message?: unknown })
      : null;
  return (
    (errObj && typeof errObj.message === 'string' ? errObj.message : '') ||
    (parsedJson && typeof parsedJson.message === 'string' ? parsedJson.message : '') ||
    `Upstream provider responded with HTTP ${status}.`
  ).slice(0, 260);
}

export async function transcribeAudioMedia(
  mediaBase64: string,
  mediaMimeType: string,
  aiModel: Partial<ActiveAiRoutingPayload> | null | undefined,
  options: AiChatServiceOptions = {}
): Promise<string> {
  const speechProvider: AiModelProvider =
    aiModel?.speechProvider === 'custom-api' ? 'custom-api' : 'gemini';
  const speechModelId = getValidatedModelId(
    aiModel?.speechModelId,
    speechProvider === 'custom-api' ? 'whisper-1' : BUILT_IN_SPEECH_MODELS[0].modelId
  );
  const timeoutMs = options.timeoutMs ?? 28_000;

  if (speechProvider === 'gemini') {
    if (DEPRECATED_GEMINI_MODELS.has(speechModelId.toLowerCase())) {
      throw new AiChatServiceError(
        400,
        `Speech model "${speechModelId}" is deprecated. Choose "gemini-3.5-transcribe".`
      );
    }
    const ai = requireGeminiClient(options);
    try {
      const response = await callWithTimeout(
        ai.models.generateContent({
          model: speechModelId,
          contents: {
            parts: [
              { inlineData: { mimeType: mediaMimeType, data: mediaBase64 } },
              {
                text: 'Transcribe the spoken audio accurately and verbatim into plain text.',
              },
            ],
          },
        }),
        timeoutMs,
        'Audio transcription timed out. Please try a shorter recording.'
      );
      const transcript = (response.text ?? '').trim();
      if (!transcript) {
        throw new AiChatServiceError(502, 'Speech-to-text model returned an empty transcript.');
      }
      return transcript;
    } catch (err) {
      throw mapGeminiError(err);
    }
  }

  // OpenAI-compatible /audio/transcriptions
  const { targetUrl, customApiKey } = await requireCustomApiCredentials(
    aiModel?.speechEndpointUrl || aiModel?.endpointUrl,
    '/audio/transcriptions',
    options
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const audioBuffer = Buffer.from(mediaBase64, 'base64');
    const ext = mediaMimeType.split('/')[1] || 'webm';
    const form = new FormData();
    form.append('model', speechModelId);
    form.append('file', new Blob([audioBuffer], { type: mediaMimeType }), `voice-memo.${ext}`);

    const upstreamRes = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customApiKey}`,
      },
      body: form,
      redirect: 'error',
      signal: controller.signal,
    });

    const rawText = await upstreamRes.text();
    if (!upstreamRes.ok) {
      const safeStatus =
        upstreamRes.status >= 400 && upstreamRes.status < 500 ? upstreamRes.status : 502;
      throw new AiChatServiceError(
        safeStatus,
        extractUpstreamErrorMessage(rawText, upstreamRes.status)
      );
    }

    let parsed: { text?: unknown } | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as { text?: unknown }) : null;
    } catch {
      parsed = null;
    }
    const transcript = sanitizeExternalText(
      typeof parsed?.text === 'string' ? parsed.text : rawText,
      12000
    );
    if (!transcript) {
      throw new AiChatServiceError(502, 'Custom speech-to-text endpoint returned empty transcript.');
    }
    return transcript;
  } catch (err) {
    if (err instanceof AiChatServiceError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AiChatServiceError(504, 'Custom speech-to-text request timed out.');
    }
    const msg = err instanceof Error ? err.message : 'Unable to reach custom speech-to-text API.';
    throw new AiChatServiceError(502, `Custom speech-to-text failed: ${msg.slice(0, 200)}`);
  } finally {
    clearTimeout(abortTimer);
  }
}

export async function runAiStructuredJson<T>(
  task: AiStructuredTaskInput<T>,
  options: AiChatServiceOptions = {}
): Promise<T> {
  const aiModel = task.aiModel;
  const provider: AiModelProvider =
    aiModel?.provider === 'custom-api' ? 'custom-api' : 'gemini';
  const modelId = getValidatedModelId(aiModel?.modelId, BUILT_IN_AI_MODELS[0].modelId);
  const timeoutMs = options.timeoutMs ?? 28_000;

  let effectivePrompt = task.prompt;
  let remainingImageBase64 = '';
  let remainingImageMime = '';

  if (task.mediaBase64 && task.mediaMimeType) {
    if (task.mediaMimeType.startsWith('audio/')) {
      const transcript = await transcribeAudioMedia(
        task.mediaBase64,
        task.mediaMimeType,
        aiModel,
        options
      );
      effectivePrompt = `${task.prompt}\n\nVOICE MEMO TRANSCRIPT:\n${transcript}`;
    } else if (task.mediaMimeType.startsWith('image/')) {
      remainingImageBase64 = task.mediaBase64;
      remainingImageMime = task.mediaMimeType;
    }
  }

  if (provider === 'gemini') {
    if (DEPRECATED_GEMINI_MODELS.has(modelId.toLowerCase())) {
      throw new AiChatServiceError(
        400,
        `Model "${modelId}" is deprecated. Choose an active model like "gemini-4-hydrogen" or "gemini-3.1-flash-lite".`
      );
    }

    const ai = requireGeminiClient(options);
    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    if (remainingImageBase64 && remainingImageMime) {
      parts.push({
        inlineData: { mimeType: remainingImageMime, data: remainingImageBase64 },
      });
    }
    parts.push({ text: effectivePrompt });

    try {
      const response = await callWithTimeout(
        ai.models.generateContent({
          model: modelId,
          contents: { parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: task.responseSchema,
          },
        }),
        timeoutMs,
        'AI request timed out. Please try again.'
      );
      return sanitizeAiPayload(parseAiJsonPayload(response.text, task.fallback));
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new AiChatServiceError(502, 'Model returned invalid JSON output.');
      }
      throw mapGeminiError(err);
    }
  }

  // Custom OpenAI-Compatible API structured JSON call
  const { targetUrl, customApiKey } = await requireCustomApiCredentials(
    aiModel?.endpointUrl,
    '/chat/completions',
    options
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), timeoutMs);

  const userContent =
    remainingImageBase64 && remainingImageMime
      ? [
          { type: 'text', text: effectivePrompt },
          {
            type: 'image_url',
            image_url: { url: `data:${remainingImageMime};base64,${remainingImageBase64}` },
          },
        ]
      : effectivePrompt;

  try {
    const upstreamRes = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customApiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: `Return ONLY valid JSON matching this schema without markdown fences:\n${task.jsonSchemaDescription}`,
          },
          { role: 'user', content: userContent },
        ],
      }),
      redirect: 'error',
      signal: controller.signal,
    });

    const rawText = await upstreamRes.text();
    if (!upstreamRes.ok) {
      const safeStatus =
        upstreamRes.status >= 400 && upstreamRes.status < 500 ? upstreamRes.status : 502;
      throw new AiChatServiceError(
        safeStatus,
        extractUpstreamErrorMessage(rawText, upstreamRes.status)
      );
    }

    interface OpenAiStructuredWrapper {
      choices?: Array<{ message?: { content?: unknown }; text?: unknown }>;
    }
    let parsedWrapper: OpenAiStructuredWrapper | null = null;
    try {
      parsedWrapper = rawText ? (JSON.parse(rawText) as OpenAiStructuredWrapper) : null;
    } catch {
      throw new AiChatServiceError(502, 'Custom AI provider returned invalid JSON response.');
    }

    const first = parsedWrapper?.choices?.[0];
    const contentText =
      typeof first?.message?.content === 'string'
        ? first.message.content
        : typeof first?.text === 'string'
          ? first.text
          : '';

    if (!contentText.trim()) {
      throw new AiChatServiceError(
        502,
        'Custom AI provider response did not include choices[0].message.content.'
      );
    }

    try {
      return sanitizeAiPayload(parseAiJsonPayload(contentText, task.fallback));
    } catch {
      throw new AiChatServiceError(502, 'Custom AI model did not return valid JSON.');
    }
  } catch (err) {
    if (err instanceof AiChatServiceError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AiChatServiceError(504, 'Custom AI request timed out.');
    }
    const msg = err instanceof Error ? err.message : 'Unable to reach custom AI provider.';
    throw new AiChatServiceError(502, `Custom AI request failed: ${msg.slice(0, 200)}`);
  } finally {
    clearTimeout(abortTimer);
  }
}

export async function runAiChatCompletion(
  input: AiChatRequestInput,
  options: AiChatServiceOptions = {}
): Promise<AiChatResult> {
  const provider: AiModelProvider = input.provider === 'custom-api' ? 'custom-api' : 'gemini';
  const modelId = getValidatedModelId(input.modelId, BUILT_IN_AI_MODELS[0].modelId);

  const messages = sanitizeMessages(input.messages);
  const baseSystemPrompt =
    typeof input.systemPrompt === 'string' && input.systemPrompt.trim()
      ? input.systemPrompt.trim().slice(0, 1200)
      : 'You are Veylo CRM Copilot, a concise and practical revenue assistant for small businesses.';
  const crmContext =
    typeof input.crmContext === 'string' && input.crmContext.trim()
      ? input.crmContext.trim().slice(0, 2500)
      : '';
  const systemInstruction = crmContext
    ? `${baseSystemPrompt}\n\nCURRENT WORKSPACE CONTEXT:\n${crmContext}`
    : baseSystemPrompt;

  const timeoutMs = options.timeoutMs ?? 28_000;

  if (provider === 'gemini') {
    if (DEPRECATED_GEMINI_MODELS.has(modelId.toLowerCase())) {
      throw new AiChatServiceError(
        400,
        `Model "${modelId}" is deprecated. Choose an active model like "gemini-4-hydrogen" or "gemini-3.1-flash-lite".`
      );
    }

    const ai = requireGeminiClient(options);

    try {
      const response = await callWithTimeout(
        ai.models.generateContent({
          model: modelId,
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          config: {
            systemInstruction,
          },
        }),
        timeoutMs,
        'AI chat request timed out.'
      );

      const reply = sanitizeExternalText(response.text ?? '', 12000);
      if (!reply) {
        throw new AiChatServiceError(502, 'Model returned an empty response.');
      }

      return {
        reply,
        modelId,
        provider: 'gemini',
        usage: response.usageMetadata?.totalTokenCount
          ? { totalTokens: response.usageMetadata.totalTokenCount }
          : undefined,
      };
    } catch (err) {
      throw mapGeminiError(err);
    }
  }

  // Custom OpenAI-compatible HTTP API endpoint
  const { targetUrl, customApiKey } = await requireCustomApiCredentials(
    input.endpointUrl,
    '/chat/completions',
    options
  );

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const upstreamRes = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customApiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: 'system', content: systemInstruction },
          ...messages.map((m) => ({ role: m.role, content: m.content })),
        ],
      }),
      redirect: 'error',
      signal: controller.signal,
    });

    const rawText = await upstreamRes.text();
    if (!upstreamRes.ok) {
      const safeStatus =
        upstreamRes.status >= 400 && upstreamRes.status < 500 ? upstreamRes.status : 502;
      throw new AiChatServiceError(
        safeStatus,
        extractUpstreamErrorMessage(rawText, upstreamRes.status)
      );
    }

    let parsedJson: Record<string, unknown> | null = null;
    try {
      parsedJson = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      parsedJson = null;
    }

    const choices = Array.isArray(parsedJson?.choices) ? parsedJson.choices : [];
    const firstChoice = choices[0] as
      | { message?: { content?: unknown }; text?: unknown }
      | undefined;
    const messageContent =
      typeof firstChoice?.message?.content === 'string'
        ? firstChoice.message.content.trim()
        : typeof firstChoice?.text === 'string'
          ? firstChoice.text.trim()
          : '';

    if (!messageContent) {
      throw new AiChatServiceError(
        502,
        'Custom AI provider response did not include choices[0].message.content.'
      );
    }

    const usageRaw =
      parsedJson?.usage && typeof parsedJson.usage === 'object'
        ? (parsedJson.usage as { total_tokens?: unknown })
        : null;

    return {
      reply: sanitizeExternalText(messageContent, 12000),
      modelId,
      provider: 'custom-api',
      usage:
        usageRaw && typeof usageRaw.total_tokens === 'number'
          ? { totalTokens: usageRaw.total_tokens }
          : undefined,
    };
  } catch (err) {
    if (err instanceof AiChatServiceError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new AiChatServiceError(504, 'Custom AI chat request timed out.');
    }
    const msg = err instanceof Error ? err.message : 'Unable to reach custom AI provider.';
    throw new AiChatServiceError(502, `Custom AI request failed: ${msg.slice(0, 200)}`);
  } finally {
    clearTimeout(abortTimer);
  }
}
