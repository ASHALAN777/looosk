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

export interface JobsRouterOptions {
  processor: BackgroundJobProcessor;
  verifyToken?: FirestoreTokenVerifier;
  isWorkspaceSuspended?: (workspaceId: string) => Promise<boolean>;
  isWorkspacePassActive?: (workspaceId: string, idToken?: string) => Promise<boolean>;
  canAccessWorkspace?: (
    caller: VerifiedCaller,
    workspaceId: string,
    idToken: string
  ) => Promise<boolean>;
}

const GUEST_SESSION_PATTERN = /^guest_[a-zA-Z0-9_-]{8,64}$/;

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

export function createJobsRouter(options: JobsRouterOptions): express.Router {
  const router = express.Router();
  const verifyToken = options.verifyToken || verifyFirebaseIdTokenViaIdentityToolkit;
  const processor = options.processor;

  const resolveCallerWorkspace = async (
    req: express.Request,
    res: express.Response
  ): Promise<string | null> => {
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

      return targetWorkspaceId;
    }

    const guestHeader = req.headers['x-guest-session'];
    const guestId = typeof guestHeader === 'string' ? guestHeader.trim() : '';
    if (GUEST_SESSION_PATTERN.test(guestId)) {
      return guestId;
    }

    res.status(401).json({
      error: 'Authentication required (Bearer Firebase ID token or valid X-Guest-Session).',
    });
    return null;
  };

  router.post('/enqueue', async (req, res) => {
    const workspaceId = await resolveCallerWorkspace(req, res);
    if (!workspaceId) return;

    const parsed = enqueueJobSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid background job enqueue payload.',
      });
      return;
    }

    const body = parsed.data;
    if (body.workspaceId && body.workspaceId !== workspaceId) {
      res.status(403).json({ error: 'Forbidden: cannot enqueue jobs for another workspace.' });
      return;
    }

    try {
      const job = await processor.enqueue({
        workspaceId,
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
    const workspaceId = await resolveCallerWorkspace(req, res);
    if (!workspaceId) return;

    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 20;
    const jobs = await processor.listJobs(workspaceId, limit);
    res.json({ jobs, stats: processor.getStats() });
  });

  router.get('/:jobId', async (req, res) => {
    const workspaceId = await resolveCallerWorkspace(req, res);
    if (!workspaceId) return;

    const { jobId } = req.params;
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid jobId format.' });
      return;
    }

    const job = await processor.getJob(workspaceId, jobId);
    if (!job) {
      res.status(404).json({ error: 'Background job not found.' });
      return;
    }
    res.json({ job });
  });

  router.post('/:jobId/cancel', async (req, res) => {
    const workspaceId = await resolveCallerWorkspace(req, res);
    if (!workspaceId) return;

    const { jobId } = req.params;
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid jobId format.' });
      return;
    }

    const job = await processor.cancelJob(workspaceId, jobId);
    if (!job) {
      res.status(404).json({ error: 'Background job not found.' });
      return;
    }
    res.json({ job });
  });

  return router;
}
