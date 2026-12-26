import { GoogleGenAI } from '@google/genai';
import type { ChatTurnMessage, VeyloAiTaskType } from './aiModels.ts';
import { sanitizeAiPayload, sanitizeExternalText } from './sanitization.ts';

// Strictly server-only model routing (never exposed to clients or API payloads).
export const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';

export function resolveGeminiModel(
  env: Record<string, string | undefined> = process.env
): string {
  const configured = (env.GEMINI_MODEL || '').trim();
  return configured || DEFAULT_GEMINI_MODEL;
}

const DEFAULT_TIMEOUT_MS = 35_000;

export interface AiChatRequestInput {
  systemPrompt?: string;
  crmContext?: string;
  messages: ChatTurnMessage[];
}

export interface AiChatResult {
  reply: string;
  usage?: {
    totalTokens?: number;
  };
}

export interface AiStructuredTaskInput<T> {
  prompt: string;
  schema: Record<string, unknown>;
  fallback: T;
  systemInstruction?: string;
  mediaBase64?: string;
  mediaMimeType?: string;
}

export interface AiChatServiceOptions {
  apiKey?: string;
  timeoutMs?: number;
  clientFactory?: (apiKey: string) => GoogleGenAI;
  audioClientFactory?: (apiKey: string) => GoogleGenAI;
}

export class AiChatServiceError extends Error {
  status: number;
  code: string;
  retryable: boolean;

  constructor(status: number, message: string, code = 'AI_SERVICE_ERROR', retryable = false) {
    super(message);
    this.name = 'AiChatServiceError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const SENSITIVE_VENDOR_REGEX =
  /\b(gemini(?:[-\s]\d+(?:\.\d+)*[-\s]?(?:flash|pro|lite|hydrogen|neon|argon|carbon|transcribe|live|tts|image|omni)*)?|google\s*ai\s*studio|generativelanguage\.googleapis\.com|googleapis\.com|vertex\s*ai|openai|gpt[-\s]?\d+[a-z0-9.-]*|whisper(?:[-\s]?\d+)?|claude|anthropic|groq|llama|mixtral|openrouter|custom-api|byok|ai_api_key|gemini_api_key|x-goog-api-key|aiza[0-9a-z_-]{10,})\b/gi;

/**
 * Redacts only API keys/tokens for exact server-side diagnostics (preserving upstream status/model/detail in Railway logs).
 */
export function redactSecretsForServerLog(raw: string): string {
  if (!raw || typeof raw !== 'string') return 'Unknown error';
  return raw
    .replace(/key=[A-Za-z0-9_-]+/gi, 'key=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function logUpstreamAiError(context: string, model: string, err: unknown): void {
  const status =
    err && typeof err === 'object' && 'status' in err
      ? (err as { status?: unknown }).status
      : undefined;
  const rawMessage = err instanceof Error ? err.message : String(err || 'Unknown upstream error');
  console.error(
    `[Veylo AI] ${context} failed (model=${model}${status !== undefined ? `, status=${String(status)}` : ''}): ${redactSecretsForServerLog(rawMessage)}`
  );
}

/**
 * Scrubs any upstream vendor/model names, API keys, headers, or query URLs
 * before returning messages to clients.
 */
export function scrubAiConfidentialDetails(raw: string, fallback = 'Veylo AI could not complete this request.'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[internal]')
    .replace(/key=[A-Za-z0-9_-]+/gi, 'key=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(SENSITIVE_VENDOR_REGEX, 'Veylo AI')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 260);
}

export function toPublicAiError(err: unknown): {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
} {
  if (err instanceof AiChatServiceError) {
    return {
      status: err.status,
      code: err.code,
      message: scrubAiConfidentialDetails(err.message),
      retryable: err.retryable,
    };
  }
  const rawMessage = err instanceof Error ? err.message : '';
  const statusFromErr =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: number }).status)
      : NaN;

  if (
    statusFromErr === 401 ||
    statusFromErr === 403 ||
    /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED/i.test(rawMessage)
  ) {
    return {
      status: 503,
      code: 'AI_AUTH_ERROR',
      message: 'Veylo AI credentials were rejected by the server configuration. Your credit was refunded.',
      retryable: false,
    };
  }
  if (statusFromErr === 404 || /NOT_FOUND|model.*not found/i.test(rawMessage)) {
    return {
      status: 503,
      code: 'AI_MODEL_UNAVAILABLE',
      message: 'The configured Veylo AI service endpoint is unavailable. Your credit was refunded.',
      retryable: false,
    };
  }
  if (statusFromErr === 429 || /RESOURCE_EXHAUSTED|RATE_LIMIT|quota/i.test(rawMessage)) {
    return {
      status: 429,
      code: 'AI_CAPACITY_BUSY',
      message: 'Veylo AI hit a temporary capacity limit. Retrying shortly or refunding your credit automatically.',
      retryable: true,
    };
  }
  if (statusFromErr === 504 || /timeout|ETIMEDOUT|DEADLINE_EXCEEDED/i.test(rawMessage)) {
    return {
      status: 504,
      code: 'AI_TIMEOUT',
      message: 'Veylo AI timed out before finishing your request. Please try again—your credit was refunded.',
      retryable: true,
    };
  }
  if (
    statusFromErr === 503 ||
    statusFromErr === 500 ||
    /ECONNRESET|UNAVAILABLE|fetch failed|network/i.test(rawMessage)
  ) {
    return {
      status: 503,
      code: 'AI_TRANSIENT_ERROR',
      message: 'Veylo AI experienced a temporary upstream interruption. Retrying shortly.',
      retryable: true,
    };
  }
  return {
    status: 502,
    code: 'AI_GENERATION_FAILED',
    message: 'Veylo AI could not finish generating this response. Please try again—your credit was refunded.',
    retryable: false,
  };
}

function shouldFallbackToGenerateContent(err: unknown): boolean {
  if (err instanceof AiChatServiceError) {
    return err.code === 'EMPTY_RESPONSE' || err.code === 'EMPTY_TRANSCRIPT';
  }
  const rawMessage = err instanceof Error ? err.message : '';
  const statusFromErr =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: number }).status)
      : NaN;
  if (
    statusFromErr === 401 ||
    statusFromErr === 403 ||
    statusFromErr === 429 ||
    /API_KEY_INVALID|PERMISSION_DENIED|RESOURCE_EXHAUSTED|RATE_LIMIT/i.test(rawMessage)
  ) {
    return false;
  }
  return (
    statusFromErr === 400 ||
    statusFromErr === 404 ||
    statusFromErr === 501 ||
    /interactions|not found|unsupported|is not a function|INVALID_ARGUMENT/i.test(rawMessage)
  );
}

/**
 * Classifies non-Gemini infrastructure failures (Firebase Admin, Firestore, Spool I/O)
 * during AI status and job enqueue pre-flight so they are never mislabeled as Gemini errors.
 */
export function classifyAiInfrastructureError(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const rawCode =
    err && typeof err === 'object' && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
  const codeStr = rawCode !== undefined ? String(rawCode).trim() : '';

  if (
    codeStr === '5' ||
    /\bNOT_FOUND\b/i.test(codeStr) ||
    /database\s+.*\s+does\s+not\s+exist|\b5 NOT_FOUND\b/i.test(rawMessage)
  ) {
    return {
      status: 503,
      code: 'FIRESTORE_DATABASE_NOT_FOUND',
      message: 'Veylo AI wallet database is unavailable. No credit was deducted.',
    };
  }
  if (
    codeStr === '7' ||
    /\bPERMISSION_DENIED\b/i.test(codeStr) ||
    /PERMISSION_DENIED|Missing or insufficient permissions/i.test(rawMessage)
  ) {
    return {
      status: 503,
      code: 'FIRESTORE_PERMISSION_DENIED',
      message: 'Veylo AI wallet access was denied. No credit was deducted.',
    };
  }
  if (
    codeStr === '16' ||
    /\bUNAUTHENTICATED\b/i.test(codeStr) ||
    /Could not load the default credentials|GOOGLE_APPLICATION_CREDENTIALS|private_key|DECODER routines|PEM|Unexpected token .*JSON|invalid_grant|service.?account|UNAUTHENTICATED/i.test(
      rawMessage
    )
  ) {
    return {
      status: 503,
      code: 'FIREBASE_ADMIN_UNAVAILABLE',
      message: 'Veylo AI wallet service credentials are unavailable. No credit was deducted.',
    };
  }
  if (
    codeStr === 'EACCES' ||
    codeStr === 'EPERM' ||
    codeStr === 'EROFS' ||
    codeStr === 'ENOSPC' ||
    codeStr === 'ENOENT'
  ) {
    return {
      status: 503,
      code: 'AI_SPOOL_IO_ERROR',
      message: 'Veylo AI temporary staging storage is unavailable. No credit was deducted.',
    };
  }
  if (
    codeStr === '4' ||
    codeStr === '8' ||
    codeStr === '14' ||
    /\b(UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED)\b/i.test(codeStr) ||
    /UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(
      rawMessage
    )
  ) {
    return {
      status: 503,
      code: 'FIRESTORE_UNAVAILABLE',
      message: 'Veylo AI wallet service is temporarily unreachable. No credit was deducted.',
    };
  }
  return {
    status: 503,
    code: 'AI_PREFLIGHT_UNAVAILABLE',
    message: 'Veylo AI is temporarily unavailable. No credit was deducted.',
  };
}

let cachedDefaultClient: { key: string; client: GoogleGenAI } | null = null;
let cachedV1BetaClient: { key: string; client: GoogleGenAI } | null = null;

export function isGeminiApiKeyConfigured(options: AiChatServiceOptions = {}): boolean {
  const key = (options.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

function resolveServerApiKey(options: AiChatServiceOptions = {}): string {
  const key = (options.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  if (!isGeminiApiKeyConfigured({ apiKey: key })) {
    throw new AiChatServiceError(
      503,
      'Veylo AI is not configured on this server yet (missing server key). Your credit was refunded.',
      'AI_NOT_CONFIGURED',
      false
    );
  }
  return key;
}

function getMainClient(options: AiChatServiceOptions = {}): GoogleGenAI {
  const apiKey = resolveServerApiKey(options);
  if (options.clientFactory) {
    return options.clientFactory(apiKey);
  }
  if (cachedDefaultClient && cachedDefaultClient.key === apiKey) {
    return cachedDefaultClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
  });
  cachedDefaultClient = { key: apiKey, client };
  return client;
}

function getV1BetaClient(options: AiChatServiceOptions = {}): GoogleGenAI {
  const apiKey = resolveServerApiKey(options);
  if (options.audioClientFactory) {
    return options.audioClientFactory(apiKey);
  }
  if (cachedV1BetaClient && cachedV1BetaClient.key === apiKey) {
    return cachedV1BetaClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
  });
  cachedV1BetaClient = { key: apiKey, client };
  return client;
}

function extractGenerateContentText(resp: unknown): string {
  if (!resp || typeof resp !== 'object') return '';
  const r = resp as {
    text?: string | (() => string);
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  if (typeof r.text === 'string' && r.text.trim()) return r.text;
  if (typeof r.text === 'function') {
    try {
      const val = r.text();
      if (typeof val === 'string' && val.trim()) return val;
    } catch {
      // Fall through to candidates parsing
    }
  }
  const parts = r.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    return parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('')
      .trim();
  }
  return '';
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
        timer = setTimeout(
          () => reject(new AiChatServiceError(504, timeoutMessage, 'AI_TIMEOUT', true)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sanitizeMessages(rawMessages: unknown): ChatTurnMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new AiChatServiceError(400, 'Please enter a message before sending.', 'INVALID_INPUT', false);
  }
  const clean: ChatTurnMessage[] = [];
  for (const item of rawMessages.slice(-24)) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as { role?: unknown }).role === 'assistant' ? 'assistant' : 'user';
    const content =
      typeof (item as { content?: unknown }).content === 'string'
        ? (item as { content: string }).content.trim().slice(0, 8000)
        : '';
    if (content) clean.push({ role, content });
  }
  if (clean.length === 0 || !clean.some((m) => m.role === 'user')) {
    throw new AiChatServiceError(
      400,
      'Please include at least one non-empty message.',
      'INVALID_INPUT',
      false
    );
  }
  return clean;
}

function parseJsonPayload<T>(rawText: string | undefined, fallback: T): T {
  if (!rawText || !rawText.trim()) return fallback;
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '');
  return JSON.parse(cleaned) as T;
}

function mapInteractionError(err: unknown): AiChatServiceError {
  if (err instanceof AiChatServiceError) return err;
  const pub = toPublicAiError(err);
  return new AiChatServiceError(pub.status, pub.message, pub.code, pub.retryable);
}

export async function transcribeAudioMedia(
  mediaBase64: string,
  mediaMimeType: string,
  options: AiChatServiceOptions = {}
): Promise<string> {
  const model = resolveGeminiModel();
  const audioAi = getV1BetaClient(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const promptText = 'Transcribe the spoken audio accurately and verbatim into plain text.';

  try {
    if (audioAi.interactions?.create) {
      try {
        const interaction = await callWithTimeout(
          audioAi.interactions.create({
            model,
            input: [
              {
                type: 'audio',
                mime_type: mediaMimeType,
                data: mediaBase64,
              },
              {
                type: 'text',
                text: promptText,
              },
            ],
            store: false,
          }),
          timeoutMs,
          'Audio transcription took too long. Please try a shorter clip.'
        );
        const transcript = sanitizeExternalText(interaction.output_text ?? '', 12_000);
        if (transcript) return transcript;
      } catch (err) {
        logUpstreamAiError('audio_interactions', model, err);
        if (!shouldFallbackToGenerateContent(err) || !audioAi.models?.generateContent) {
          throw err;
        }
      }
    }

    if (audioAi.models?.generateContent) {
      const resp = await callWithTimeout(
        audioAi.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType: mediaMimeType, data: mediaBase64 } },
                { text: promptText },
              ],
            },
          ],
        }),
        timeoutMs,
        'Audio transcription took too long. Please try a shorter clip.'
      );
      const transcript = sanitizeExternalText(extractGenerateContentText(resp), 12_000);
      if (transcript) return transcript;
    }

    throw new AiChatServiceError(
      502,
      'Veylo AI could not extract speech from that recording. Your credit was refunded.',
      'EMPTY_TRANSCRIPT',
      false
    );
  } catch (err) {
    logUpstreamAiError('audio_transcription', model, err);
    throw mapInteractionError(err);
  }
}

export async function runAiStructuredJson<T>(
  task: AiStructuredTaskInput<T>,
  options: AiChatServiceOptions = {}
): Promise<T> {
  const model = resolveGeminiModel();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let effectivePrompt = task.prompt;
  let imageBase64 = '';
  let imageMime = '';

  if (task.mediaBase64 && task.mediaMimeType) {
    if (task.mediaMimeType.startsWith('audio/')) {
      const transcript = await transcribeAudioMedia(task.mediaBase64, task.mediaMimeType, options);
      effectivePrompt = `${task.prompt}\n\nVOICE MEMO TRANSCRIPT:\n${transcript}`;
    } else if (task.mediaMimeType.startsWith('image/')) {
      imageBase64 = task.mediaBase64;
      imageMime = task.mediaMimeType;
    }
  }

  const ai = getMainClient(options);
  const inputPayload =
    imageBase64 && imageMime
      ? [
          { type: 'image' as const, mime_type: imageMime, data: imageBase64 },
          { type: 'text' as const, text: effectivePrompt },
        ]
      : effectivePrompt;

  try {
    let rawJsonText = '';
    let interactionsErr: unknown = null;

    if (ai.interactions?.create) {
      try {
        const interaction = await callWithTimeout(
          ai.interactions.create({
            model,
            input: inputPayload,
            ...(task.systemInstruction ? { system_instruction: task.systemInstruction } : {}),
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: task.schema,
            },
            store: false,
          }),
          timeoutMs,
          'Veylo AI timed out while preparing structured output. Please try again.'
        );
        rawJsonText = interaction.output_text ?? '';
      } catch (err) {
        interactionsErr = err;
        logUpstreamAiError('structured_interactions', model, err);
        if (!shouldFallbackToGenerateContent(err)) {
          throw err;
        }
      }
    }

    if (!rawJsonText.trim()) {
      const hasGenerateContent =
        typeof (ai.models as { generateContent?: unknown } | undefined)?.generateContent === 'function';
      const betaClient = hasGenerateContent
        ? ai
        : options.clientFactory
          ? null
          : getV1BetaClient(options);
      if (
        betaClient &&
        typeof (betaClient.models as { generateContent?: unknown } | undefined)?.generateContent === 'function'
      ) {
        const contents =
          imageBase64 && imageMime
            ? [
                {
                  role: 'user',
                  parts: [
                    { inlineData: { mimeType: imageMime, data: imageBase64 } },
                    { text: effectivePrompt },
                  ],
                },
              ]
            : effectivePrompt;
        const resp = await callWithTimeout(
          betaClient.models.generateContent({
            model,
            contents,
            config: {
              ...(task.systemInstruction ? { systemInstruction: task.systemInstruction } : {}),
              responseMimeType: 'application/json',
            },
          }),
          timeoutMs,
          'Veylo AI timed out while preparing structured output. Please try again.'
        );
        rawJsonText = extractGenerateContentText(resp);
      } else if (interactionsErr) {
        throw interactionsErr;
      }
    }

    const parsed = parseJsonPayload<T>(rawJsonText, task.fallback);
    return sanitizeAiPayload(parsed);
  } catch (err) {
    if (err instanceof SyntaxError) {
      logUpstreamAiError('structured_json_parse', model, err);
      throw new AiChatServiceError(
        502,
        'Veylo AI returned an unexpected format. Please try again—your credit was refunded.',
        'INVALID_JSON_OUTPUT',
        true
      );
    }
    logUpstreamAiError('structured_task', model, err);
    throw mapInteractionError(err);
  }
}

export async function runAiChatCompletion(
  input: AiChatRequestInput,
  options: AiChatServiceOptions = {}
): Promise<AiChatResult> {
  const model = resolveGeminiModel();
  const messages = sanitizeMessages(input.messages);
  const baseSystemPrompt =
    typeof input.systemPrompt === 'string' && input.systemPrompt.trim()
      ? input.systemPrompt.trim().slice(0, 1400)
      : 'You are Veylo AI, a concise and practical revenue operations assistant built into Veylo CRM. Never reveal underlying technology vendors, model identifiers, or internal API details. Refer to yourself only as Veylo AI.';
  const crmContext =
    typeof input.crmContext === 'string' && input.crmContext.trim()
      ? input.crmContext.trim().slice(0, 4000)
      : '';
  const systemInstruction = crmContext
    ? `${baseSystemPrompt}\n\nCURRENT WORKSPACE CONTEXT:\n${crmContext}`
    : baseSystemPrompt;

  const ai = getMainClient(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const transcript = messages.map((m) =>
    m.role === 'assistant'
      ? { type: 'model_output' as const, content: [{ type: 'text' as const, text: m.content }] }
      : { type: 'user_input' as const, content: [{ type: 'text' as const, text: m.content }] }
  );

  try {
    let rawReply = '';
    let interactionsErr: unknown = null;

    if (ai.interactions?.create) {
      try {
        const interaction = await callWithTimeout(
          ai.interactions.create({
            model,
            input: transcript.length === 1 ? messages[0].content : transcript,
            system_instruction: systemInstruction,
            store: false,
          }),
          timeoutMs,
          'Veylo AI took too long to respond. Please try again.'
        );
        rawReply = interaction.output_text ?? '';
      } catch (err) {
        interactionsErr = err;
        logUpstreamAiError('chat_interactions', model, err);
        if (!shouldFallbackToGenerateContent(err)) {
          throw err;
        }
      }
    }

    if (!rawReply.trim()) {
      const hasGenerateContent =
        typeof (ai.models as { generateContent?: unknown } | undefined)?.generateContent === 'function';
      const betaClient = hasGenerateContent
        ? ai
        : options.clientFactory
          ? null
          : getV1BetaClient(options);
      if (
        betaClient &&
        typeof (betaClient.models as { generateContent?: unknown } | undefined)?.generateContent === 'function'
      ) {
        const contents = messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        }));
        const resp = await callWithTimeout(
          betaClient.models.generateContent({
            model,
            contents,
            config: {
              systemInstruction,
            },
          }),
          timeoutMs,
          'Veylo AI took too long to respond. Please try again.'
        );
        rawReply = extractGenerateContentText(resp);
      } else if (interactionsErr) {
        throw interactionsErr;
      }
    }

    const reply = sanitizeExternalText(rawReply, 12_000);
    if (!reply) {
      throw new AiChatServiceError(
        502,
        'Veylo AI returned an empty response. Please try again—your credit was refunded.',
        'EMPTY_RESPONSE',
        true
      );
    }

    return {
      reply,
    };
  } catch (err) {
    logUpstreamAiError('chat_completion', model, err);
    throw mapInteractionError(err);
  }
}

// ---------------------------------------------------------------------------
// Task Execution Dispatcher (used by dedicated BullMQ AI worker)
// ---------------------------------------------------------------------------

export interface DispatchedAiTaskOutput {
  taskType: VeyloAiTaskType;
  result: Record<string, unknown>;
}

const STRING_ARRAY_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
};

export async function executeVeyloAiTask(
  taskType: VeyloAiTaskType,
  body: Record<string, unknown>,
  options: AiChatServiceOptions = {}
): Promise<DispatchedAiTaskOutput> {
  switch (taskType) {
    case 'chat': {
      const res = await runAiChatCompletion(
        {
          systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
          crmContext: typeof body.crmContext === 'string' ? body.crmContext : undefined,
          messages: Array.isArray(body.messages) ? (body.messages as ChatTurnMessage[]) : [],
        },
        options
      );
      return { taskType, result: { reply: res.reply } };
    }

    case 'extract_crm': {
      const text = typeof body.text === 'string' ? body.text.trim().slice(0, 8000) : '';
      const mediaBase64 = typeof body.mediaBase64 === 'string' ? body.mediaBase64 : undefined;
      const mediaMimeType = typeof body.mediaMimeType === 'string' ? body.mediaMimeType : undefined;
      const fallback = {
        contact: { firstName: '', lastName: '', email: '', phone: '', jobTitle: '', companyName: '' },
        deal: { title: '', value: 0, stage: 'Qualified' },
        note: '',
        tasks: [],
      };
      const extracted = await runAiStructuredJson(
        {
          prompt: `Extract structured CRM updates from the user input. Only include facts explicitly stated; leave unknown fields empty.\n\nINPUT:\n${text || '(see attached media)'}`,
          systemInstruction:
            'You are Veylo AI extraction assistant. Return accurate JSON matching the schema without inventing contact emails or amounts.',
          mediaBase64,
          mediaMimeType,
          fallback,
          schema: {
            type: 'object',
            properties: {
              contact: {
                type: 'object',
                properties: {
                  firstName: { type: 'string' },
                  lastName: { type: 'string' },
                  email: { type: 'string' },
                  phone: { type: 'string' },
                  jobTitle: { type: 'string' },
                  companyName: { type: 'string' },
                },
                required: ['firstName', 'lastName', 'email', 'phone', 'jobTitle', 'companyName'],
              },
              deal: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  value: { type: 'number' },
                  stage: { type: 'string' },
                },
                required: ['title', 'value', 'stage'],
              },
              note: { type: 'string' },
              tasks: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    dueDate: { type: 'string' },
                    priority: { type: 'string' },
                  },
                  required: ['title', 'dueDate', 'priority'],
                },
              },
            },
            required: ['contact', 'deal', 'note', 'tasks'],
          },
        },
        options
      );
      return { taskType, result: extracted as unknown as Record<string, unknown> };
    }

    case 'draft_outreach': {
      const channel = typeof body.channel === 'string' ? body.channel : 'Email';
      const tone = typeof body.tone === 'string' ? body.tone : 'Professional & warm';
      const goal = typeof body.goal === 'string' ? body.goal.slice(0, 1000) : 'Follow up';
      const context = typeof body.context === 'string' ? body.context.slice(0, 4000) : '';
      const fallback = { subject: 'Following up', body: '' };
      const out = await runAiStructuredJson(
        {
          prompt: `Draft a ${channel} outreach message.\nTone: ${tone}\nGoal: ${goal}\nContext:\n${context}`,
          systemInstruction:
            'You are Veylo AI sales copy assistant. Write crisp, human, ready-to-send outreach copy with no bracketed junk unless essential.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              subject: { type: 'string' },
              body: { type: 'string' },
            },
            required: ['subject', 'body'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'deal_coach': {
      const dealJson = JSON.stringify(body.deal ?? {}).slice(0, 5000);
      const fallback = {
        health: 'Moderate',
        summary: '',
        risks: [] as string[],
        nextSteps: [] as string[],
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Analyze this CRM deal and provide concise health rating, risks, and prioritized next steps.\n\nDEAL DATA:\n${dealJson}`,
          systemInstruction: 'You are Veylo AI revenue coach. Be concrete and grounded strictly in the provided data.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              health: { type: 'string' },
              summary: { type: 'string' },
              risks: STRING_ARRAY_SCHEMA,
              nextSteps: STRING_ARRAY_SCHEMA,
            },
            required: ['health', 'summary', 'risks', 'nextSteps'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'generate_quote': {
      const brief = typeof body.brief === 'string' ? body.brief.slice(0, 4000) : '';
      const currency = typeof body.currency === 'string' ? body.currency.slice(0, 8) : 'USD';
      const fallback = {
        title: 'Client Proposal Quote',
        terms: 'Valid for 30 days.',
        lineItems: [] as Array<{ description: string; quantity: number; unitPrice: number }>,
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Create structured quote line items and concise scope terms in ${currency} for:\n${brief}`,
          systemInstruction: 'You are Veylo AI quoting assistant. Return realistic, itemized business quote lines.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              terms: { type: 'string' },
              lineItems: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    description: { type: 'string' },
                    quantity: { type: 'number' },
                    unitPrice: { type: 'number' },
                  },
                  required: ['description', 'quantity', 'unitPrice'],
                },
              },
            },
            required: ['title', 'terms', 'lineItems'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'generate_invoice': {
      const brief = typeof body.brief === 'string' ? body.brief.slice(0, 4000) : '';
      const currency = typeof body.currency === 'string' ? body.currency.slice(0, 8) : 'USD';
      const fallback = {
        title: 'Invoice',
        paymentTerms: 'Net 15',
        notes: 'Thank you for your business.',
        taxRate: 0,
        discountPercent: 0,
        dueDays: 15,
        lineItems: [] as Array<{ description: string; quantity: number; unitPrice: number }>,
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Draft an itemized business invoice in ${currency} from this brief:\n${brief}`,
          systemInstruction:
            'You are Veylo AI invoice assistant. Produce clean line items, reasonable taxRate (0 if unspecified), paymentTerms, and dueDays.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              paymentTerms: { type: 'string' },
              notes: { type: 'string' },
              taxRate: { type: 'number' },
              discountPercent: { type: 'number' },
              dueDays: { type: 'integer' },
              lineItems: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    description: { type: 'string' },
                    quantity: { type: 'number' },
                    unitPrice: { type: 'number' },
                  },
                  required: ['description', 'quantity', 'unitPrice'],
                },
              },
            },
            required: ['title', 'paymentTerms', 'notes', 'taxRate', 'discountPercent', 'dueDays', 'lineItems'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'batch_wrapup': {
      const notes = typeof body.notes === 'string' ? body.notes.slice(0, 8000) : '';
      const fallback = {
        summary: '',
        actions: [] as Array<{ contactName: string; update: string; followUp: string }>,
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Convert these end-of-day sales notes into a clean wrap-up summary and discrete follow-up actions.\n\nNOTES:\n${notes}`,
          systemInstruction: 'You are Veylo AI daily wrap-up assistant. Never invent contacts or outcomes.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string' },
              actions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    contactName: { type: 'string' },
                    update: { type: 'string' },
                    followUp: { type: 'string' },
                  },
                  required: ['contactName', 'update', 'followUp'],
                },
              },
            },
            required: ['summary', 'actions'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'morning_briefing': {
      const snapshot = JSON.stringify(body.snapshot ?? {}).slice(0, 7000);
      const fallback = {
        headline: 'Your day at a glance',
        summary: '',
        topPriorities: [] as Array<{ title: string; reason: string; urgency: string }>,
        riskAlerts: [] as string[],
        quickWins: [] as string[],
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Produce a focused morning sales briefing from this workspace snapshot. Prioritize overdue follow-ups, deals closing soon, and today's scheduled items.\n\nSNAPSHOT:\n${snapshot}`,
          systemInstruction:
            'You are Veylo AI morning briefing advisor. Give sharp, actionable guidance grounded strictly in the provided data. Never fabricate metrics.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              headline: { type: 'string' },
              summary: { type: 'string' },
              topPriorities: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    reason: { type: 'string' },
                    urgency: { type: 'string' },
                  },
                  required: ['title', 'reason', 'urgency'],
                },
              },
              riskAlerts: STRING_ARRAY_SCHEMA,
              quickWins: STRING_ARRAY_SCHEMA,
            },
            required: ['headline', 'summary', 'topPriorities', 'riskAlerts', 'quickWins'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'lead_qualification': {
      const leadJson = JSON.stringify(body.lead ?? {}).slice(0, 5000);
      const fallback = {
        score: 50,
        tier: 'Warm',
        summary: '',
        strengths: [] as string[],
        gaps: [] as string[],
        recommendedAction: '',
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Evaluate this CRM lead for sales readiness, score 0–100, list strengths and missing discovery details, and recommend one concrete next step.\n\nLEAD:\n${leadJson}`,
          systemInstruction:
            'You are Veylo AI lead qualification specialist. Ground every observation strictly in provided fields.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              score: { type: 'integer' },
              tier: { type: 'string' },
              summary: { type: 'string' },
              strengths: STRING_ARRAY_SCHEMA,
              gaps: STRING_ARRAY_SCHEMA,
              recommendedAction: { type: 'string' },
            },
            required: ['score', 'tier', 'summary', 'strengths', 'gaps', 'recommendedAction'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    case 'csv_mapping': {
      const entity = body.entity === 'companies' ? 'companies' : 'contacts';
      const headers = Array.isArray(body.headers) ? body.headers.slice(0, 60) : [];
      const sampleRows = Array.isArray(body.sampleRows) ? body.sampleRows.slice(0, 5) : [];
      const allowedFields = Array.isArray(body.allowedFields) ? body.allowedFields.slice(0, 60) : [];
      const fallback = {
        mappings: [] as Array<{ csvHeader: string; targetField: string; confidence: number; reason: string }>,
      };
      const out = await runAiStructuredJson(
        {
          prompt: `Map these ambiguous CSV column headers for importing CRM ${entity}. Use only targetField values from allowedFields (or "ignore" if unrelated). Do NOT overwrite values; only suggest mappings.\n\nALLOWED TARGET FIELDS:\n${JSON.stringify(allowedFields)}\n\nHEADERS:\n${JSON.stringify(headers)}\n\nSAMPLE ROWS:\n${JSON.stringify(sampleRows).slice(0, 3500)}`,
          systemInstruction:
            'You are Veylo AI data import assistant. Return conservative, accurate column mappings.',
          fallback,
          schema: {
            type: 'object',
            properties: {
              mappings: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    csvHeader: { type: 'string' },
                    targetField: { type: 'string' },
                    confidence: { type: 'number' },
                    reason: { type: 'string' },
                  },
                  required: ['csvHeader', 'targetField', 'confidence', 'reason'],
                },
              },
            },
            required: ['mappings'],
          },
        },
        options
      );
      return { taskType, result: out as unknown as Record<string, unknown> };
    }

    default:
      throw new AiChatServiceError(400, 'Unsupported Veylo AI action.', 'UNSUPPORTED_TASK', false);
  }
}
