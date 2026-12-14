import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { redactSecretsForLog, sanitizeExternalText } from './sanitization.ts';

export class OutboundWebhookHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'OutboundWebhookHttpError';
    this.status = status;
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

export function validateWebhookUrlSyntax(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new OutboundWebhookHttpError(400, 'Webhook URL cannot be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OutboundWebhookHttpError(400, 'Webhook URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new OutboundWebhookHttpError(400, 'Webhook URL must use HTTPS (https://).');
  }
  if (parsed.username || parsed.password) {
    throw new OutboundWebhookHttpError(
      400,
      'Webhook URL must not contain embedded credentials.'
    );
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new OutboundWebhookHttpError(400, 'Webhook URL must include a hostname.');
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
    throw new OutboundWebhookHttpError(
      400,
      'Webhook host is not allowed (must be a public HTTPS domain).'
    );
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4 && isPrivateOrLoopbackIPv4(host)) {
    throw new OutboundWebhookHttpError(
      400,
      'Webhook URL cannot target private, loopback, or metadata IP addresses.'
    );
  }
  if (ipVersion === 6 && isPrivateOrLoopbackIPv6(host)) {
    throw new OutboundWebhookHttpError(
      400,
      'Webhook URL cannot target private or loopback IPv6 addresses.'
    );
  }
  return parsed.toString();
}

export async function validateWebhookUrlWithDns(
  rawUrl: string,
  dnsLookup: (host: string) => Promise<Array<{ address: string; family: number }>> = (host) =>
    dns.lookup(host, { all: true })
): Promise<string> {
  const safeUrl = validateWebhookUrlSyntax(rawUrl);
  const parsed = new URL(safeUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host) === 0) {
    let resolved: Array<{ address: string; family: number }> = [];
    try {
      resolved = await dnsLookup(host);
    } catch {
      throw new OutboundWebhookHttpError(400, 'Webhook hostname could not be resolved.');
    }
    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new OutboundWebhookHttpError(400, 'Webhook hostname could not be resolved.');
    }
    if (
      resolved.some((entry) => {
        const ver = net.isIP(entry.address);
        if (ver === 4) return isPrivateOrLoopbackIPv4(entry.address);
        if (ver === 6) return isPrivateOrLoopbackIPv6(entry.address);
        return true;
      })
    ) {
      throw new OutboundWebhookHttpError(
        400,
        'Webhook host resolves to a restricted private IP address.'
      );
    }
  }
  return safeUrl;
}

export function computeWebhookSignature(
  payloadJson: string,
  signingSecret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000)
): string {
  const cleanSecret = signingSecret.trim();
  const signedPayload = `${timestampSeconds}.${payloadJson}`;
  const digest = crypto
    .createHmac('sha256', cleanSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

export interface DeliverOutboundWebhookParams {
  webhookUrl: string;
  event: string;
  payload: Record<string, unknown>;
  signingSecret?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  timeoutMs?: number;
}

export interface DeliverOutboundWebhookResult {
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  responsePreview: string;
  signed: boolean;
}

export async function deliverOutboundWebhook({
  webhookUrl,
  event,
  payload,
  signingSecret,
  fetchImpl = fetch,
  dnsLookup,
  timeoutMs = 8000,
}: DeliverOutboundWebhookParams): Promise<DeliverOutboundWebhookResult> {
  const safeUrl = await validateWebhookUrlWithDns(webhookUrl, dnsLookup);
  const timestampSec = Math.floor(Date.now() / 1000);
  const bodyObj = {
    event,
    timestamp: new Date(timestampSec * 1000).toISOString(),
    data: payload,
  };
  const bodyString = JSON.stringify(bodyObj);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Veylo-CRM-Webhook/1.0',
    'X-Veylo-Event': sanitizeExternalText(event, 80),
    'X-Veylo-Timestamp': String(timestampSec),
  };

  const cleanSecret = typeof signingSecret === 'string' ? signingSecret.trim() : '';
  if (cleanSecret) {
    headers['X-Veylo-Signature'] = computeWebhookSignature(bodyString, cleanSecret, timestampSec);
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetchImpl(safeUrl, {
      method: 'POST',
      headers,
      body: bodyString,
      redirect: 'error',
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const rawText = await resp.text().catch(() => '');
    const responsePreview = sanitizeExternalText(redactSecretsForLog(rawText), 320) || `HTTP ${resp.status}`;
    return {
      ok: resp.ok,
      statusCode: resp.status,
      latencyMs,
      responsePreview,
      signed: Boolean(cleanSecret),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const msg =
      err instanceof Error && err.name === 'AbortError'
        ? 'Request timed out after 8 seconds'
        : err instanceof Error
          ? err.message
          : 'Network delivery error';
    return {
      ok: false,
      statusCode: 0,
      latencyMs,
      responsePreview: sanitizeExternalText(redactSecretsForLog(msg), 320),
      signed: Boolean(cleanSecret),
    };
  } finally {
    clearTimeout(timer);
  }
}
