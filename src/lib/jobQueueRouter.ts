import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import {
  FirestoreTokenVerifier,
  isValidFirestoreId,
  VerifiedCaller,
  verifyFirebaseIdTokenViaIdentityToolkit,
} from './firestoreApi';
import {
  BackgroundJobProcessor,
  BackgroundJobType,
  EnqueueJobInput,
} from './jobQueue';

export type GuestJobScope = 'jobs:enqueue' | 'jobs:read' | 'jobs:cancel';

const ALLOWED_GUEST_SCOPES = new Set<GuestJobScope>([
  'jobs:enqueue',
  'jobs:read',
  'jobs:cancel',
]);

const DEFAULT_GUEST_SCOPES: GuestJobScope[] = [
  'jobs:enqueue',
  'jobs:read',
  'jobs:cancel',
];

const GUEST_TOKEN_AUDIENCE = 'veylo-jobs';
const GUEST_SESSION_AUDIENCE = 'veylo-jobs-session';
const GUEST_SUB_PATTERN = /^guest_[a-f0-9]{16,64}$/;
const DEFAULT_GUEST_TOKEN_TTL_MS = 5 * 60_000;
const DEFAULT_GUEST_SESSION_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ENQUEUE_PAYLOAD_BYTES = 512 * 1024; // 512 KB
const DEFAULT_MAX_GUEST_ENQUEUE_BYTES = 256 * 1024; // 256 KB

// Ephemeral CSPRNG fallback strictly for non-production preview/test runtimes without env secrets
const EPHEMERAL_DEV_HMAC_KEY = crypto.randomBytes(32).toString('hex');

export interface JobsRouterOptions {
  processor: BackgroundJobProcessor;
  verifyToken?: FirestoreTokenVerifier;
  guestTokenSecret?: string;
  guestTokenTtlMs?: number;
  maxEnqueuePayloadBytes?: number;
  maxGuestEnqueueBytes?: number;
  guestRateLimitWindowMs?: number;
  guestRateLimitMaxEnqueues?: number;
  guestTokenIssueMaxPerMin?: number;
  isWorkspaceSuspended?: (workspaceId: string) => Promise<boolean>;
  isWorkspacePassActive?: (workspaceId: string, idToken?: string) => Promise<boolean>;
  canAccessWorkspace?: (
    caller: VerifiedCaller,
    workspaceId: string,
    idToken: string
  ) => Promise<boolean>;
}

const enqueueJobSchema = z
  .object({
    workspaceId: z.string().trim().max(128).optional(),
    type: z.enum([
      'bulk_csv_contacts_import',
      'bulk_csv_companies_import',
      'outreach_campaign_batch',
    ] as [BackgroundJobType, ...BackgroundJobType[]]),
    label: z.string().trim().max(160).optional(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

const guestTokenRequestSchema = z
  .object({
    scope: z
      .union([
        z.string().trim().min(1).max(120),
        z.array(z.string().trim().min(1).max(40)).min(1).max(5),
      ])
      .optional(),
    sessionToken: z.string().trim().min(1).max(1500).optional(),
  })
  .strict();

interface SignedGuestPayload {
  v: 1;
  typ: 'request' | 'session';
  sub: string;
  aud: string;
  scope: string[];
  jti: string;
  iat: number;
  exp: number;
}

function resolveHmacKey(explicitSecret?: string): Buffer | null {
  const raw =
    explicitSecret?.trim() ||
    process.env.VEYLO_JOB_TOKEN_SECRET?.trim() ||
    process.env.VEYLO_SPOOL_SECRET?.trim() ||
    process.env.APP_SECRET?.trim() ||
    process.env.MASTER_SESSION_SECRET?.trim() ||
    '';

  if (raw) {
    return crypto.createHash('sha256').update(`veylo-jobs-guest-v1:${raw}`, 'utf8').digest();
  }

  if (process.env.NODE_ENV === 'production') {
    return null;
  }

  return crypto
    .createHash('sha256')
    .update(`veylo-jobs-guest-dev:${EPHEMERAL_DEV_HMAC_KEY}`, 'utf8')
    .digest();
}

function signGuestJwtLike(payload: SignedGuestPayload, hmacKey: Buffer): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', hmacKey).update(body, 'utf8').digest('base64url');
  return `v1.${body}.${sig}`;
}

function verifyGuestJwtLike(token: string, hmacKey: Buffer): SignedGuestPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
    return null;
  }
  const [, body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', hmacKey).update(body, 'utf8').digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SignedGuestPayload;
    if (
      !decoded ||
      decoded.v !== 1 ||
      typeof decoded.sub !== 'string' ||
      !GUEST_SUB_PATTERN.test(decoded.sub) ||
      typeof decoded.aud !== 'string' ||
      !Array.isArray(decoded.scope) ||
      typeof decoded.jti !== 'string' ||
      decoded.jti.length < 8 ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function extractRawGuestToken(req: express.Request): string {
  const tokenHeader = req.headers['x-guest-token'];
  if (typeof tokenHeader === 'string' && tokenHeader.trim()) {
    return tokenHeader.trim();
  }
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const guestAuthMatch = authHeader.match(/^Guest\s+(.+)$/i);
  if (guestAuthMatch && guestAuthMatch[1].trim()) {
    return guestAuthMatch[1].trim();
  }
  const legacySessionHeader = req.headers['x-guest-session'];
  if (typeof legacySessionHeader === 'string' && legacySessionHeader.trim()) {
    return legacySessionHeader.trim();
  }
  return '';
}

function parseRequestedScopes(rawScope?: string | string[]): GuestJobScope[] | null {
  if (rawScope === undefined) {
    return [...DEFAULT_GUEST_SCOPES];
  }
  const tokens = Array.isArray(rawScope)
    ? rawScope
    : rawScope.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const deduped: GuestJobScope[] = [];
  for (const item of tokens) {
    if (!ALLOWED_GUEST_SCOPES.has(item as GuestJobScope)) {
      return null;
    }
    if (!deduped.includes(item as GuestJobScope)) {
      deduped.push(item as GuestJobScope);
    }
  }
  return deduped;
}

class SlidingBucketLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly maxBuckets = 5000
  ) {}

  consume(key: string, nowMs = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const cutoff = nowMs - this.windowMs;
    const prev = this.buckets.get(key) || [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)),
      };
    }
    active.push(nowMs);
    this.buckets.set(key, active);
    if (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey) this.buckets.delete(oldestKey);
    }
    return { allowed: true, retryAfterSec: 0 };
  }
}

export function createJobsRouter(options: JobsRouterOptions): express.Router {
  const router = express.Router();
  const verifyToken = options.verifyToken || verifyFirebaseIdTokenViaIdentityToolkit;
  const processor = options.processor;
  const guestTokenTtlMs = Math.max(10_000, Math.min(15 * 60_000, options.guestTokenTtlMs ?? DEFAULT_GUEST_TOKEN_TTL_MS));
  const maxEnqueuePayloadBytes = options.maxEnqueuePayloadBytes ?? DEFAULT_MAX_ENQUEUE_PAYLOAD_BYTES;
  const maxGuestEnqueueBytes = options.maxGuestEnqueueBytes ?? DEFAULT_MAX_GUEST_ENQUEUE_BYTES;

  // Replay protection store for single-use guest token JTIs (jti -> expMs)
  const consumedJtis = new Map<string, number>();
  const guestTokenIssueLimiter = new SlidingBucketLimiter(
    options.guestRateLimitWindowMs ?? 60_000,
    options.guestTokenIssueMaxPerMin ?? 60
  );
  const guestEnqueueLimiter = new SlidingBucketLimiter(
    options.guestRateLimitWindowMs ?? 60_000,
    options.guestRateLimitMaxEnqueues ?? 15
  );

  const pruneConsumedJtis = (nowMs: number) => {
    for (const [jti, expMs] of consumedJtis.entries()) {
      if (expMs <= nowMs) {
        consumedJtis.delete(jti);
      }
    }
    while (consumedJtis.size > 10_000) {
      const oldestKey = consumedJtis.keys().next().value;
      if (!oldestKey) break;
      consumedJtis.delete(oldestKey);
    }
  };

  router.post('/guest-token', (req, res) => {
    const hmacKey = resolveHmacKey(options.guestTokenSecret);
    if (!hmacKey) {
      res.status(503).json({ error: 'Job token signing secret is not configured.' });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = guestTokenIssueLimiter.consume(`issue:${clientIp}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many guest token requests. Please wait a moment.' });
      return;
    }

    const parsed = guestTokenRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid guest job token request.',
      });
      return;
    }

    const scopes = parseRequestedScopes(parsed.data.scope);
    if (!scopes) {
      res.status(400).json({
        error: 'Unsupported guest job token scope requested.',
      });
      return;
    }

    const nowMs = Date.now();
    let sub: string | null = null;
    if (parsed.data.sessionToken) {
      const verifiedSession = verifyGuestJwtLike(parsed.data.sessionToken, hmacKey);
      if (
        !verifiedSession ||
        verifiedSession.typ !== 'session' ||
        verifiedSession.aud !== GUEST_SESSION_AUDIENCE ||
        !verifiedSession.scope.includes('jobs:session') ||
        verifiedSession.exp <= nowMs
      ) {
        res.status(401).json({ error: 'Invalid or expired guest session token.' });
        return;
      }
      sub = verifiedSession.sub;
    } else {
      sub = `guest_${crypto.randomBytes(12).toString('hex')}`;
    }

    const tokenExp = nowMs + guestTokenTtlMs;
    const jti = crypto.randomUUID();
    const requestPayload: SignedGuestPayload = {
      v: 1,
      typ: 'request',
      sub,
      aud: GUEST_TOKEN_AUDIENCE,
      scope: scopes,
      jti,
      iat: nowMs,
      exp: tokenExp,
    };
    const token = signGuestJwtLike(requestPayload, hmacKey);

    const sessionExp = nowMs + DEFAULT_GUEST_SESSION_TTL_MS;
    const sessionToken =
      parsed.data.sessionToken ||
      signGuestJwtLike(
        {
          v: 1,
          typ: 'session',
          sub,
          aud: GUEST_SESSION_AUDIENCE,
          scope: ['jobs:session'],
          jti: crypto.randomUUID(),
          iat: nowMs,
          exp: sessionExp,
        },
        hmacKey
      );

    res.status(200).json({
      ok: true,
      token,
      sessionToken,
      guestId: sub,
      aud: GUEST_TOKEN_AUDIENCE,
      scope: scopes,
      jti,
      exp: tokenExp,
      expiresAt: new Date(tokenExp).toISOString(),
    });
  });

  const resolveCallerWorkspace = async (
    req: express.Request,
    res: express.Response,
    requiredScope: GuestJobScope
  ): Promise<{ workspaceId: string; isGuest: boolean } | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);

    if (bearerMatch && bearerMatch[1].trim()) {
      const idToken = bearerMatch[1].trim();
      const caller = await verifyToken(idToken);
      if (!caller) {
        res.status(401).json({ error: 'Invalid or expired authentication token.' });
        return null;
      }
      if (!caller.emailVerified) {
        res.status(403).json({ error: 'Email verification is required for background jobs.' });
        return null;
      }
      if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
        res.status(403).json({ error: 'Account is suspended or inactive.' });
        return null;
      }

      const headerWsId =
        typeof req.headers['x-workspace-id'] === 'string'
          ? req.headers['x-workspace-id'].trim()
          : '';
      const defaultWsId =
        caller.role === 'company_staff' && caller.companyId ? caller.companyId : caller.uid;
      const targetWorkspaceId = headerWsId || defaultWsId;

      if (!isValidFirestoreId(targetWorkspaceId)) {
        res.status(400).json({ error: 'Invalid workspaceId format.' });
        return null;
      }

      if (targetWorkspaceId !== caller.uid && !(caller.emailVerified && caller.admin === true)) {
        const directClaimMember =
          Boolean(caller.companyId) &&
          caller.companyId === targetWorkspaceId &&
          (caller.role === 'company_admin' || caller.role === 'company_staff');
        const verifiedMember =
          directClaimMember ||
          (options.canAccessWorkspace
            ? await options.canAccessWorkspace(caller, targetWorkspaceId, idToken)
            : false);
        if (!verifiedMember) {
          res.status(403).json({ error: 'Forbidden: workspace access denied.' });
          return null;
        }
      }

      if (
        options.isWorkspaceSuspended &&
        !(caller.emailVerified && caller.admin === true) &&
        (await options.isWorkspaceSuspended(targetWorkspaceId))
      ) {
        res.status(403).json({ error: 'Forbidden: workspace is suspended by platform operations.' });
        return null;
      }

      if (
        options.isWorkspacePassActive &&
        !(caller.emailVerified && caller.admin === true) &&
        !(await options.isWorkspacePassActive(targetWorkspaceId, idToken))
      ) {
        res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error:
            'Subscription required: purchase or renew a workspace pass in Pricing & Billing to run CRM jobs.',
        });
        return null;
      }

      return { workspaceId: targetWorkspaceId, isGuest: false };
    }

    const rawGuestToken = extractRawGuestToken(req);
    if (!rawGuestToken) {
      res.status(401).json({
        error: 'Authentication required (Bearer Firebase ID token or signed guest job token).',
      });
      return null;
    }

    const hmacKey = resolveHmacKey(options.guestTokenSecret);
    if (!hmacKey) {
      res.status(503).json({ error: 'Job token signing secret is not configured.' });
      return null;
    }

    const nowMs = Date.now();
    pruneConsumedJtis(nowMs);

    const verified = verifyGuestJwtLike(rawGuestToken, hmacKey);
    if (
      !verified ||
      verified.typ !== 'request' ||
      verified.aud !== GUEST_TOKEN_AUDIENCE ||
      verified.exp <= nowMs
    ) {
      res.status(401).json({
        error: 'Invalid or expired guest job token.',
      });
      return null;
    }

    if (!verified.scope.includes(requiredScope)) {
      res.status(403).json({
        error: `Forbidden: guest job token does not include required scope "${requiredScope}".`,
      });
      return null;
    }

    if (consumedJtis.has(verified.jti)) {
      res.status(401).json({
        error: 'Guest job token has already been used.',
      });
      return null;
    }

    consumedJtis.set(verified.jti, verified.exp);

    if (requiredScope === 'jobs:enqueue') {
      const rate = guestEnqueueLimiter.consume(`enq:${verified.sub}`, nowMs);
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSec));
        res.status(429).json({ error: 'Guest background job rate limit exceeded. Please slow down.' });
        return null;
      }
    }

    return { workspaceId: verified.sub, isGuest: true };
  };

  router.post('/enqueue', async (req, res) => {
    const callerCtx = await resolveCallerWorkspace(req, res, 'jobs:enqueue');
    if (!callerCtx) return;

    const payloadBytes = Buffer.byteLength(JSON.stringify(req.body ?? {}), 'utf8');
    const maxBytes = callerCtx.isGuest ? maxGuestEnqueueBytes : maxEnqueuePayloadBytes;
    if (payloadBytes > maxBytes) {
      res.status(413).json({
        error: `Background job payload exceeds maximum allowed size (${maxBytes} bytes).`,
      });
      return;
    }

    const parsed = enqueueJobSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid background job enqueue payload.',
      });
      return;
    }

    const body = parsed.data;
    if (body.workspaceId && body.workspaceId !== callerCtx.workspaceId) {
      res.status(403).json({ error: 'Forbidden: cannot enqueue jobs for another workspace.' });
      return;
    }

    try {
      const job = await processor.enqueue({
        workspaceId: callerCtx.workspaceId,
        type: body.type,
        label: body.label,
        payload: body.payload as unknown as EnqueueJobInput['payload'],
      });
      res.status(202).json({ job });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to enqueue background job.';
      const status = message.includes('queue limit') ? 429 : 400;
      res.status(status).json({ error: message });
    }
  });

  router.get('/', async (req, res) => {
    const callerCtx = await resolveCallerWorkspace(req, res, 'jobs:read');
    if (!callerCtx) return;

    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 20;
    const jobs = await processor.listJobs(callerCtx.workspaceId, limit);
    res.json({ jobs, stats: processor.getStats() });
  });

  router.get('/:jobId', async (req, res) => {
    const callerCtx = await resolveCallerWorkspace(req, res, 'jobs:read');
    if (!callerCtx) return;

    const { jobId } = req.params;
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid jobId format.' });
      return;
    }

    const job = await processor.getJob(callerCtx.workspaceId, jobId);
    if (!job) {
      res.status(404).json({ error: 'Background job not found.' });
      return;
    }
    res.json({ job });
  });

  router.post('/:jobId/cancel', async (req, res) => {
    const callerCtx = await resolveCallerWorkspace(req, res, 'jobs:cancel');
    if (!callerCtx) return;

    const { jobId } = req.params;
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid jobId format.' });
      return;
    }

    const job = await processor.cancelJob(callerCtx.workspaceId, jobId);
    if (!job) {
      res.status(404).json({ error: 'Background job not found.' });
      return;
    }
    res.json({ job });
  });

  return router;
}
