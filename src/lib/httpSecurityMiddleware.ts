import type express from 'express';
import { redactSecretsForLog } from './sanitization.ts';

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'code',
  'state',
  'secret',
  'key',
  'apikey',
  'api_key',
  'password',
  'sig',
  'signature',
]);

/**
 * Strips or masks sensitive query parameters before writing request paths to audit logs.
 */
export function sanitizePathForAuditLog(rawUrl: string): string {
  const input = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : '/';
  const qIdx = input.indexOf('?');
  if (qIdx < 0) return input.slice(0, 300);

  const pathPart = input.slice(0, qIdx).slice(0, 240);
  const queryPart = input.slice(qIdx + 1);
  if (!queryPart) return pathPart;

  try {
    const params = new URLSearchParams(queryPart);
    const out = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        out.append(k, '[REDACTED]');
      } else {
        out.append(k, v.slice(0, 80));
      }
    }
    const qs = out.toString();
    return qs ? `${pathPart}?${qs}`.slice(0, 360) : pathPart;
  } catch {
    return pathPart;
  }
}

export interface ApiRequestLogEntry {
  event: 'http_request';
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ip: string;
  userId: string | null;
  workspaceId: string | null;
  userAgent: string;
  requestBody?: string;
  responseBody?: string;
}

export interface ApiRequestLoggerOptions {
  logRequestBody?: boolean;
  logResponseBody?: boolean;
  sink?: (entry: ApiRequestLogEntry) => void;
}

function isEnvFlagEnabled(name: string): boolean {
  const raw = (process.env[name] || '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function safeTruncateRedacted(payload: unknown, maxLen = 1000): string {
  const redacted = redactSecretsForLog(payload);
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

/**
 * Structured HTTP request audit logger for /api routes.
 * Captures method, sanitized path, status, duration, IP, workspaceId, userId, and User-Agent.
 * Optional LOG_REQUEST_BODY / LOG_RESPONSE_BODY env flags always run through redactSecretsForLog().
 */
export function createApiRequestLogger(
  options: ApiRequestLoggerOptions = {}
): express.RequestHandler {
  const sink =
    options.sink ??
    ((entry: ApiRequestLogEntry) => {
      if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') return;
      console.info(JSON.stringify(entry));
    });

  return (req, res, next) => {
    const startNs = process.hrtime.bigint();
    const shouldLogReqBody = options.logRequestBody ?? isEnvFlagEnabled('LOG_REQUEST_BODY');
    const shouldLogResBody = options.logResponseBody ?? isEnvFlagEnabled('LOG_RESPONSE_BODY');

    let capturedResponseBody: unknown;
    if (shouldLogResBody && typeof res.json === 'function') {
      const originalJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        capturedResponseBody = body;
        return originalJson(body);
      }) as typeof res.json;
    }

    res.on('finish', () => {
      const pathOnly = (req.path || '/').toLowerCase();
      // Skip healthy liveness/readiness polling noise to keep audit logs signal-rich
      if ((pathOnly === '/health' || pathOnly === '/ready') && res.statusCode < 400) {
        return;
      }

      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const wsHeader = req.headers['x-workspace-id'];
      const workspaceId =
        (typeof res.locals?.workspaceId === 'string' && res.locals.workspaceId) ||
        (typeof wsHeader === 'string' && wsHeader.trim() ? wsHeader.trim().slice(0, 128) : null);
      const userId =
        typeof res.locals?.authUserId === 'string' && res.locals.authUserId
          ? res.locals.authUserId
          : null;
      const uaRaw = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
      const entry: ApiRequestLogEntry = {
        event: 'http_request',
        method: req.method,
        path: sanitizePathForAuditLog(req.originalUrl || req.url || req.path || '/'),
        status: res.statusCode,
        durationMs: Math.round(elapsedMs * 100) / 100,
        ip: String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64),
        userId,
        workspaceId,
        userAgent: uaRaw.replace(/[\r\n]+/g, ' ').slice(0, 160) || 'unknown',
      };

      if (shouldLogReqBody && req.body !== undefined && req.body !== null) {
        entry.requestBody = safeTruncateRedacted(req.body);
      }
      if (shouldLogResBody && capturedResponseBody !== undefined) {
        entry.responseBody = safeTruncateRedacted(capturedResponseBody);
      }

      try {
        sink(entry);
      } catch {
        // Logging must never crash request handling
      }
    });

    next();
  };
}

export interface ApiErrorHandlerOptions {
  isProduction: boolean;
  logger?: (message: string) => void;
}

/**
 * Final catch-all Express error handler.
 * Never exposes stack traces or internal system details in production.
 */
export function createApiErrorHandler(
  options: ApiErrorHandlerOptions
): express.ErrorRequestHandler {
  const logger =
    options.logger ??
    ((msg: string) => {
      console.error(msg);
    });

  return (err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) {
      return;
    }
    const safePath = sanitizePathForAuditLog(req.originalUrl || req.url || req.path || '/');
    const redactedErr = redactSecretsForLog(err);
    logger(`[unhandled_error] ${req.method} ${safePath} :: ${redactedErr}`);

    const rawStatus =
      err && typeof err === 'object' && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : 500;
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;

    if (req.path.startsWith('/api') || (req.originalUrl || '').startsWith('/api')) {
      if (options.isProduction || status >= 500) {
        const body: Record<string, unknown> = {
          error: status >= 500 ? 'Internal server error.' : 'Request could not be processed.',
        };
        if (!options.isProduction) {
          body.detail = redactedErr.slice(0, 400);
        }
        res.status(status).json(body);
        return;
      }
      res.status(status).json({
        error: 'Request could not be processed.',
        detail: redactedErr.slice(0, 400),
      });
      return;
    }

    res
      .status(status)
      .type('text/plain')
      .send(status >= 500 ? 'Internal server error.' : 'Request could not be processed.');
  };
}
