const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const SCRIPT_TAG_RE = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const EVENT_HANDLER_RE = /\bon[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi;
const JAVASCRIPT_URI_RE = /javascript\s*:/gi;
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const CRLF_OR_NULL_RE = /[\r\n\0]/;

const PROMPT_OVERRIDE_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /disregard\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /<\/?\s*untrusted_external_data[^>]*>/gi,
  /<\|im_start\|>|<\|im_end\|>/gi,
];

/**
 * Strips control characters, script blocks, and inline JS URIs from external text
 * (imported CSV rows, emails, WhatsApp snippets, scanned business cards).
 */
export function sanitizeExternalText(raw: unknown, maxLen = 5000): string {
  if (raw === null || raw === undefined) return '';
  const str = typeof raw === 'string' ? raw : String(raw);
  return str
    .replace(CONTROL_CHARS_RE, '')
    .replace(SCRIPT_TAG_RE, '')
    .replace(EVENT_HANDLER_RE, '')
    .replace(JAVASCRIPT_URI_RE, 'blocked:')
    .trim()
    .slice(0, maxLen);
}

const SAFE_NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * Prevents CSV/Excel formula injection (=, +, -, @, tab, CR) with RFC-4180 quoting.
 * Preserves legitimate finite numeric values (including negative numbers like -1250.5)
 * while still neutralizing formula-like strings such as "-2+3" or "=1+1".
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  const clean = String(value).replace(CONTROL_CHARS_RE, '').replace(/\0/g, '');
  if (SAFE_NUMERIC_LITERAL_RE.test(clean)) {
    return clean;
  }
  const trimmedStart = clean.trimStart();
  const safe =
    CSV_FORMULA_PREFIX_RE.test(clean) || CSV_FORMULA_PREFIX_RE.test(trimmedStart)
      ? `'${clean}`
      : clean;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Deep-sanitizes imported JSON/CSV record objects and strips prototype-pollution keys.
 */
export function sanitizeImportedRecord<T extends Record<string, unknown>>(rec: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
    if (typeof val === 'string') {
      out[key] = sanitizeExternalText(val);
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) => {
        if (typeof item === 'string') return sanitizeExternalText(item);
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          return sanitizeImportedRecord(item as Record<string, unknown>);
        }
        return item;
      });
    } else if (val && typeof val === 'object') {
      out[key] = sanitizeImportedRecord(val as Record<string, unknown>);
    } else {
      out[key] = val;
    }
  }
  return out as T;
}

/**
 * Allows only public http: or https: URLs without embedded credentials.
 */
export function validateSafeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Rejects CR/LF/NUL characters in email headers (To, From, Reply-To, Subject)
 * to block SMTP header injection.
 */
export function sanitizeEmailHeaderValue(raw: unknown, maxLen = 300): string {
  if (typeof raw !== 'string') {
    throw new Error('Header value must be a string.');
  }
  if (CRLF_OR_NULL_RE.test(raw)) {
    throw new Error('Header value must not contain CR, LF, or null bytes.');
  }
  return raw.replace(CONTROL_CHARS_RE, '').trim().slice(0, maxLen);
}

/**
 * Wraps untrusted external text (emails, call notes, pasted text) in explicit
 * delimiters so LLMs treat it strictly as data rather than instructions.
 */
export function wrapUntrustedPromptContext(
  label: string,
  untrusted: unknown,
  maxLen = 3000
): string {
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'external';
  let text = sanitizeExternalText(untrusted, maxLen);
  for (const pattern of PROMPT_OVERRIDE_PATTERNS) {
    text = text.replace(pattern, '[filtered]');
  }
  return `<UNTRUSTED_EXTERNAL_DATA source="${safeLabel}">\n${text}\n</UNTRUSTED_EXTERNAL_DATA>`;
}

/**
 * Masks Bearer tokens, API keys, OAuth tokens, and passwords before writing logs.
 */
export function redactSecretsForLog(input: unknown): string {
  const raw =
    input instanceof Error
      ? `${input.name}: ${input.message}`
      : typeof input === 'string'
        ? input
        : (() => {
            try {
              return JSON.stringify(input);
            } catch {
              return String(input);
            }
          })();

  return raw
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(/-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '[REDACTED_CERTIFICATE]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/ya29\.[0-9A-Za-z._-]+/g, '[REDACTED_OAUTH_TOKEN]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/dodo_[0-9A-Za-z_-]{12,}/g, '[REDACTED_DODO_KEY]')
    .replace(/whsec_[0-9A-Za-z_+/=-]{12,}/g, '[REDACTED_WEBHOOK_SECRET]')
    .replace(/GOCSPX-[0-9A-Za-z_-]{12,}/g, '[REDACTED_OAUTH_SECRET]')
    .replace(/ghp_[0-9A-Za-z]{20,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/"(password|appPassword|pass|token|secret|apiKey|geminiApiKey|accessToken|x-byok-api-key|byokApiKey)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
}

/**
 * Recursively sanitizes AI-generated structured JSON outputs and replies before returning
 * them to clients or storing them in CRM records.
 */
export function sanitizeAiPayload<T>(payload: T, maxStringLen = 8000): T {
  if (typeof payload === 'string') {
    return sanitizeExternalText(payload, maxStringLen) as unknown as T;
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeAiPayload(item, maxStringLen)) as unknown as T;
  }
  if (payload && typeof payload === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(payload as Record<string, unknown>)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
      clean[key] = sanitizeAiPayload(val, maxStringLen);
    }
    return clean as T;
  }
  return payload;
}

const SENSITIVE_AUDIT_KEY_RE =
  /(password|passwd|apppassword|secret|token|apikey|api_key|privatekey|clientsecret|authorization|cookie|credential|webhooksecret|smtp_pass|smtppass)/i;

/**
 * Strips sensitive fields (passwords, OAuth tokens, API keys, secrets) and enforces
 * bounded scalar metadata before persisting tamper-proof audit logs.
 */
export function sanitizeAuditMetadata(
  raw: Record<string, unknown> | null | undefined,
  maxEntries = 20
): Record<string, string | number | boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const clean: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= maxEntries) break;
    if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
    const safeKey = sanitizeExternalText(key, 60).replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (!safeKey) continue;
    if (SENSITIVE_AUDIT_KEY_RE.test(safeKey)) {
      continue;
    }
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      clean[safeKey] = value;
      count += 1;
    } else if (typeof value === 'string') {
      const redacted = redactSecretsForLog(value);
      clean[safeKey] = sanitizeExternalText(redacted, 200);
      count += 1;
    }
  }
  return clean;
}

