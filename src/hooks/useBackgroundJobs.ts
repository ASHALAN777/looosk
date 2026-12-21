import { useCallback, useEffect, useRef, useState } from 'react';
import { auth, isFirebaseConfigured } from '../lib/firebase';
import { getActiveWorkspaceHeaderId } from '../lib/authHeaders';
import {
  Campaign,
  Company,
  Contact,
  CustomFieldDefinition,
  LeadSource,
  LifecycleStage,
  OutreachCampaignRunRecord,
} from '../types/crm';
import type { CsvColumnMapping } from '../utils/csvImportSchema';
import { todayISO } from '../utils/formatters';
import type { CrmActions } from './useCrmData';

export type BackgroundJobType =
  | 'bulk_csv_contacts_import'
  | 'bulk_csv_companies_import'
  | 'outreach_campaign_batch';

export type BackgroundJobStatus =
  | 'queued'
  | 'processing'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BackgroundJobProgress {
  processed: number;
  total: number;
  percent: number;
  succeeded: number;
  skipped: number;
  failed: number;
  unknown?: number;
  message: string;
}

export interface BulkContactsJobPayload {
  headers: string[];
  rows: string[][];
  mappings: CsvColumnMapping[];
  customFields?: CustomFieldDefinition[];
  existingEmails?: string[];
  existingPhoneKeys?: string[];
  existingCompanyNames?: string[];
  skipExistingDuplicates?: boolean;
  autoCreateCompanies?: boolean;
}

export interface BulkCompaniesJobPayload {
  headers: string[];
  rows: string[][];
  mappings: CsvColumnMapping[];
  customFields?: CustomFieldDefinition[];
  existingCompanyNames?: string[];
  existingDomains?: string[];
  skipExistingDuplicates?: boolean;
}

export interface OutreachBatchRecipient {
  contactId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  companyName?: string;
  customValues?: Record<string, string>;
  emailOptOut?: boolean;
}

export const OUTREACH_HISTORY_CAMPAIGN_NAME = 'Outreach Email History';

export interface OutreachBatchJobPayload {
  campaignId: string;
  campaignName: string;
  channel: 'Email' | 'WhatsApp' | 'SMS';
  subjectTemplate: string;
  bodyTemplate: string;
  senderAccountId?: string;
  senderName?: string;
  bookingLink?: string;
  painPoint?: string;
  throttleMs?: number;
  recipients: OutreachBatchRecipient[];
}

export interface NormalizedContactImportOutput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  jobTitle: string;
  companyName: string;
  lifecycleStage: LifecycleStage;
  leadStatus: Contact['leadStatus'];
  leadScore: number;
  source: LeadSource;
  tags: string[];
  notes: string;
  lastContactedAt: string;
  customValues: Record<string, string>;
}

export interface NormalizedCompanyImportOutput {
  name: string;
  domain: string;
  industry: string;
  size: Company['size'];
  annualRevenue: number;
  phone: string;
  city: string;
  country: string;
  accountType: Company['accountType'];
  notes: string;
  customValues: Record<string, string>;
}

export interface RenderedOutreachItem {
  contactId: string;
  contactName: string;
  email: string;
  channel: 'Email' | 'WhatsApp' | 'SMS';
  subject: string;
  body: string;
  status: 'queued' | 'sending' | 'sent' | 'failed' | 'delivery_unknown' | 'cancelled' | 'skipped' | 'rendered_only';
  error?: string;
  attemptId?: string;
  messageId?: string;
  deliveredAt?: string;
}

export type BackgroundJobResult =
  | {
      kind: 'bulk_csv_contacts_import';
      importedContacts: NormalizedContactImportOutput[];
      autoCompanies: string[];
      skippedDuplicates: number;
      rowErrors: string[];
    }
  | {
      kind: 'bulk_csv_companies_import';
      importedCompanies: NormalizedCompanyImportOutput[];
      skippedDuplicates: number;
      rowErrors: string[];
    }
  | {
      kind: 'outreach_campaign_batch';
      campaignId: string;
      campaignName: string;
      channel: 'Email' | 'WhatsApp' | 'SMS';
      deliveries: RenderedOutreachItem[];
    };

export interface BackgroundJobRecord {
  id: string;
  workspaceId: string;
  type: BackgroundJobType;
  label: string;
  status: BackgroundJobStatus;
  progress: BackgroundJobProgress;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  committedAt?: string | null;
  commitKey?: string | null;
  error: string | null;
  result: BackgroundJobResult | null;
}

const GUEST_SESSION_TOKEN_KEY = 'veylo_guest_job_session_token';

let inMemoryGuestSessionToken: string | null = null;

function readStoredGuestSessionToken(inMemoryOnly = false): string | undefined {
  if (inMemoryOnly) {
    return inMemoryGuestSessionToken || undefined;
  }
  if (typeof window === 'undefined') return undefined;
  try {
    return window.sessionStorage.getItem(GUEST_SESSION_TOKEN_KEY) || inMemoryGuestSessionToken || undefined;
  } catch {
    return inMemoryGuestSessionToken || undefined;
  }
}

function writeStoredGuestSessionToken(token: string, inMemoryOnly = false): void {
  inMemoryGuestSessionToken = token;
  if (inMemoryOnly || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(GUEST_SESSION_TOKEN_KEY, token);
  } catch {
    // Fallback cleanly to memory
  }
}

function clearStoredGuestSessionToken(): void {
  inMemoryGuestSessionToken = null;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(GUEST_SESSION_TOKEN_KEY);
  } catch {
    // Ignore storage restriction
  }
}

async function fetchSignedGuestToken(
  scope: 'jobs:enqueue' | 'jobs:read' | 'jobs:cancel',
  inMemoryOnly = false
): Promise<string | null> {
  const existingSession = readStoredGuestSessionToken(inMemoryOnly);
  const res = await fetch('/api/jobs/guest-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope,
      ...(existingSession ? { sessionToken: existingSession } : {}),
    }),
  });
  if (res.status === 401 && existingSession) {
    clearStoredGuestSessionToken();
    const retryRes = await fetch('/api/jobs/guest-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    if (!retryRes.ok) return null;
    const retryData = (await retryRes.json().catch(() => ({}))) as {
      token?: string;
      sessionToken?: string;
    };
    if (retryData.sessionToken) writeStoredGuestSessionToken(retryData.sessionToken, inMemoryOnly);
    return retryData.token || null;
  }
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    token?: string;
    sessionToken?: string;
  };
  if (data.sessionToken) writeStoredGuestSessionToken(data.sessionToken, inMemoryOnly);
  return data.token || null;
}

async function buildJobAuthHeaders(
  scope: 'jobs:enqueue' | 'jobs:read' | 'jobs:cancel',
  inMemoryOnly = false
): Promise<Record<string, string>> {
  const currentUser = isFirebaseConfigured && auth ? auth.currentUser : null;
  if (currentUser && currentUser.emailVerified) {
    try {
      const token = await currentUser.getIdToken();
      if (token) {
        const wsId = getActiveWorkspaceHeaderId();
        return {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(wsId ? { 'X-Workspace-Id': wsId } : {}),
        };
      }
    } catch {
      // Fall through to signed guest token if ID token fetch fails
    }
  }
  const signedGuestToken = await fetchSignedGuestToken(scope, inMemoryOnly);
  return {
    'Content-Type': 'application/json',
    ...(signedGuestToken ? { 'X-Guest-Token': signedGuestToken } : {}),
  };
}

interface UseBackgroundJobsOptions {
  actions: CrmActions;
  companies: Company[];
  contacts: Contact[];
  campaigns: Campaign[];
  isDemoMode?: boolean;
}

export function useBackgroundJobs({
  actions,
  companies,
  contacts,
  campaigns,
  isDemoMode = false,
}: UseBackgroundJobsOptions) {
  const [jobs, setJobs] = useState<BackgroundJobRecord[]>([]);

  const actionsRef = useRef(actions);
  const companiesRef = useRef(companies);
  const contactsRef = useRef(contacts);
  const campaignsRef = useRef(campaigns);

  actionsRef.current = actions;
  companiesRef.current = companies;
  contactsRef.current = contacts;
  campaignsRef.current = campaigns;

  const committedIdsRef = useRef<Set<string>>(new Set());
  const committingIdsRef = useRef<Set<string>>(new Set());
  const dismissedIdsRef = useRef<Set<string>>(new Set());
  const pollErrorCountRef = useRef(0);
  const [commitErrors, setCommitErrors] = useState<Record<string, string>>({});

  const commitCompletedJob = useCallback(async (job: BackgroundJobRecord) => {
    if (
      job.status !== 'completed' ||
      !job.result ||
      Boolean(job.committedAt) ||
      committedIdsRef.current.has(job.id) ||
      committingIdsRef.current.has(job.id)
    ) {
      return;
    }

    const deterministicRunId = `run_${job.id}`;
    committingIdsRef.current.add(job.id);
    try {
      if (job.result.kind === 'bulk_csv_contacts_import') {
        const companyIdByName = new Map<string, string>();
        for (const c of companiesRef.current) {
          companyIdByName.set(c.name.trim().toLowerCase(), c.id);
        }

        for (const companyName of job.result.autoCompanies) {
          const norm = companyName.trim().toLowerCase();
          if (!norm || companyIdByName.has(norm)) continue;
          const matchingContact = job.result.importedContacts.find(
            (ct) => ct.companyName.trim().toLowerCase() === norm
          );
          const createdId = await actionsRef.current.createCompany({
            name: companyName.trim(),
            domain: '',
            industry: 'General',
            size: '1-10',
            annualRevenue: 0,
            phone: matchingContact?.phone || '',
            city: '',
            country: '',
            accountType: 'Prospect',
            notes: 'Auto-created from CSV contact import.',
            customValues: {},
          });
          companyIdByName.set(norm, createdId);
        }

        const mappedContacts = job.result.importedContacts.map((r) => ({
          firstName: r.firstName,
          lastName: r.lastName,
          email: r.email,
          phone: r.phone,
          jobTitle: r.jobTitle,
          companyId: r.companyName
            ? companyIdByName.get(r.companyName.trim().toLowerCase()) || ''
            : '',
          companyName: r.companyName,
          lifecycleStage: r.lifecycleStage,
          leadStatus: r.leadStatus,
          leadScore: r.leadScore,
          source: r.source,
          tags: r.tags,
          notes: r.notes,
          lastContactedAt: r.lastContactedAt || todayISO(),
          customValues: r.customValues,
        }));

        for (let i = 0; i < mappedContacts.length; i += 500) {
          await actionsRef.current.importContactsBulk(mappedContacts.slice(i, i + 500));
        }
      } else if (job.result.kind === 'bulk_csv_companies_import') {
        const rows = job.result.importedCompanies;
        for (let i = 0; i < rows.length; i += 500) {
          await actionsRef.current.importCompaniesBulk(rows.slice(i, i + 500));
        }
      } else if (job.result.kind === 'outreach_campaign_batch') {
        const { campaignId, campaignName, channel, deliveries } = job.result;
        const contactById = new Map<string, Contact>();
        for (const c of contactsRef.current) {
          contactById.set(c.id, c);
        }

        let targetCampaign =
          campaignsRef.current.find((c) => c.id === campaignId) ||
          campaignsRef.current.find(
            (c) =>
              c.kind === 'Email Template' &&
              c.name.trim().toLowerCase() === OUTREACH_HISTORY_CAMPAIGN_NAME.toLowerCase()
          );

        const existingHistory = Array.isArray(targetCampaign?.outreachHistory)
          ? targetCampaign.outreachHistory
          : [];
        const alreadyInByos = existingHistory.some(
          (run) => run.id === deterministicRunId || run.sourceJobId === job.id
        );

        // Deduplicate deliveries by recipient attemptId/email so counters count unique outcomes only.
        const uniqueByRecipient = new Map<string, (typeof deliveries)[number]>();
        for (const d of deliveries) {
          const key = d.attemptId || `${d.contactId}:${(d.email || '').trim().toLowerCase()}`;
          if (!uniqueByRecipient.has(key)) {
            uniqueByRecipient.set(key, d);
          }
        }
        const uniqueDeliveries = Array.from(uniqueByRecipient.values());
        const sentItems = uniqueDeliveries.filter((d) => d.status === 'sent');
        const failedItems = uniqueDeliveries.filter((d) => d.status === 'failed');
        const unknownItems = uniqueDeliveries.filter((d) => d.status === 'delivery_unknown');
        const skippedItems = uniqueDeliveries.filter((d) => d.status === 'skipped');

        if (!alreadyInByos) {
          // CRM Activity logged STRICTLY for provider-confirmed status === 'sent'
          for (const delivery of sentItems) {
            const contact = contactById.get(delivery.contactId);
            await actionsRef.current.createActivity({
              type: channel,
              subject: delivery.subject || campaignName,
              body: delivery.body,
              status: 'Completed',
              priority: 'Medium',
              dueDate: todayISO(),
              outcome: `Batch ${channel} sent via "${campaignName}" [job:${job.id}]${delivery.messageId ? ` [msg:${delivery.messageId}]` : ''}`,
              contactId: delivery.contactId,
              contactName: delivery.contactName,
              companyId: contact?.companyId || '',
              companyName: contact?.companyName || '',
              dealId: '',
              dealTitle: '',
            });

            if (contact) {
              await actionsRef.current.updateContact(contact.id, {
                lastContactedAt: todayISO(),
                leadStatus: contact.leadStatus === 'New' ? 'Attempted' : contact.leadStatus,
              });
            }
          }

          let targetCampaignId = targetCampaign?.id || '';
          if (!targetCampaign) {
            targetCampaignId = await actionsRef.current.createCampaign({
              kind: 'Email Template',
              name: OUTREACH_HISTORY_CAMPAIGN_NAME,
              subject: 'Sent Outreach Emails',
              body: 'Automatic BYOS history of sent single and bulk outreach emails.',
              status: 'Active',
              sentCount: 0,
              replyCount: 0,
              conversionCount: 0,
              mappedCustomFieldIds: [],
            });
          }

          const firstContent = uniqueDeliveries.find((d) => d.subject || d.body);
          const runRecord: OutreachCampaignRunRecord = {
            id: deterministicRunId,
            sourceJobId: job.id,
            campaignId: targetCampaignId,
            campaignName: campaignName || OUTREACH_HISTORY_CAMPAIGN_NAME,
            channel,
            subjectTemplate: firstContent?.subject || undefined,
            bodyTemplate: firstContent?.body || undefined,
            executedAt: job.completedAt || new Date().toISOString(),
            totalRecipients: uniqueDeliveries.length,
            sentCount: sentItems.length,
            failedCount: failedItems.length,
            unknownCount: unknownItems.length,
            skippedCount: skippedItems.length,
            recipientResults: uniqueDeliveries.map((d) => ({
              contactId: d.contactId,
              contactName: d.contactName,
              email: d.email,
              status:
                d.status === 'queued' || d.status === 'sending'
                  ? 'delivery_unknown'
                  : d.status,
              ...(d.attemptId ? { attemptId: d.attemptId } : {}),
              ...(d.messageId ? { messageId: d.messageId } : {}),
              error: d.error,
              deliveredAt: d.deliveredAt,
            })),
          };

          await actionsRef.current.updateCampaign(targetCampaignId, {
            sentCount: (targetCampaign?.sentCount || 0) + sentItems.length,
            outreachHistory: [runRecord, ...existingHistory].slice(0, 100),
          });
        }
      }

      // Persist durable commit marker on server so refresh/other tabs never double-commit.
      try {
        const headers = await buildJobAuthHeaders('jobs:cancel', isDemoMode);
        await fetch(`/api/jobs/${encodeURIComponent(job.id)}/mark-committed`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ commitKey: deterministicRunId }),
        });
      } catch {
        // BYOS deterministic run ID still prevents duplicate commits on next poll/refresh
      }

      committedIdsRef.current.add(job.id);
      setCommitErrors((prev) => {
        if (!prev[job.id]) return prev;
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to save task results to workspace.';
      // Keep job retryable instead of falsely marking it committed in memory.
      setCommitErrors((prev) => ({ ...prev, [job.id]: msg }));
    } finally {
      committingIdsRef.current.delete(job.id);
    }
  }, [isDemoMode]);

  const fetchActiveJobs = useCallback(async (): Promise<'ok' | 'auth_stop' | 'retry_backoff'> => {
    try {
      const headers = await buildJobAuthHeaders('jobs:read', isDemoMode);
      const res = await fetch('/api/jobs?limit=15', { headers });
      if (res.status === 401 || res.status === 403) {
        return 'auth_stop';
      }
      if (!res.ok) {
        pollErrorCountRef.current = Math.min(6, pollErrorCountRef.current + 1);
        return 'retry_backoff';
      }

      pollErrorCountRef.current = 0;
      const data = (await res.json()) as { jobs?: BackgroundJobRecord[] };
      const incoming = Array.isArray(data.jobs) ? data.jobs : [];

      for (const job of incoming) {
        if (
          job.status === 'completed' &&
          job.result &&
          !job.committedAt &&
          !committedIdsRef.current.has(job.id)
        ) {
          void commitCompletedJob(job);
        }
      }

      setJobs((prev) => {
        const merged = new Map<string, BackgroundJobRecord>();
        for (const existing of prev) {
          if (!dismissedIdsRef.current.has(existing.id)) {
            merged.set(existing.id, existing);
          }
        }
        for (const j of incoming) {
          if (!dismissedIdsRef.current.has(j.id)) {
            merged.set(j.id, j);
          }
        }
        return Array.from(merged.values()).sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
      });
      return 'ok';
    } catch {
      pollErrorCountRef.current = Math.min(6, pollErrorCountRef.current + 1);
      return 'retry_backoff';
    }
  }, [commitCompletedJob, isDemoMode]);

  const hasActiveJobs = jobs.some(
    (j) => j.status === 'queued' || j.status === 'processing'
  );

  useEffect(() => {
    if (!hasActiveJobs) {
      pollErrorCountRef.current = 0;
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(async () => {
        if (cancelled) return;
        const outcome = await fetchActiveJobs();
        if (cancelled || outcome === 'auth_stop') return;
        const nextDelay =
          outcome === 'ok'
            ? 250
            : Math.min(10_000, 500 * Math.pow(2, pollErrorCountRef.current));
        scheduleNext(nextDelay);
      }, delayMs);
    };

    scheduleNext(60);

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [hasActiveJobs, fetchActiveJobs]);

  const enqueueJob = useCallback(
    async (
      type: BackgroundJobType,
      payload: OutreachBatchJobPayload,
      label?: string
    ): Promise<BackgroundJobRecord> => {
      const headers = await buildJobAuthHeaders('jobs:enqueue', isDemoMode);
      const res = await fetch('/api/jobs/enqueue', {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, label, payload }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        job?: BackgroundJobRecord;
        error?: string;
      };
      if (!res.ok || !data.job) {
        throw new Error(data.error || 'Failed to queue background job.');
      }

      const queuedJob = data.job;
      setJobs((prev) => [queuedJob, ...prev.filter((j) => j.id !== queuedJob.id)]);
      return queuedJob;
    },
    [isDemoMode]
  );

  const enqueueOutreachBatchJob = useCallback(
    (payload: OutreachBatchJobPayload, label?: string) =>
      enqueueJob('outreach_campaign_batch', payload, label),
    [enqueueJob]
  );

  const cancelJob = useCallback(async (jobId: string) => {
    try {
      const headers = await buildJobAuthHeaders('jobs:cancel', isDemoMode);
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      if (!res.ok) return;
      const data = (await res.json()) as { job?: BackgroundJobRecord };
      if (data.job) {
        setJobs((prev) => prev.map((j) => (j.id === jobId ? data.job! : j)));
      }
    } catch {
      // Ignore transient cancel failure
    }
  }, [isDemoMode]);

  const pauseJob = useCallback(async (jobId: string) => {
    try {
      const headers = await buildJobAuthHeaders('jobs:cancel', isDemoMode);
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/pause`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      if (!res.ok) return;
      const data = (await res.json()) as { job?: BackgroundJobRecord };
      if (data.job) {
        setJobs((prev) => prev.map((j) => (j.id === jobId ? data.job! : j)));
      }
    } catch {
      // Ignore transient pause failure
    }
  }, [isDemoMode]);

  const resumeJob = useCallback(async (jobId: string) => {
    try {
      const headers = await buildJobAuthHeaders('jobs:cancel', isDemoMode);
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/resume`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      if (!res.ok) return;
      const data = (await res.json()) as { job?: BackgroundJobRecord };
      if (data.job) {
        setJobs((prev) => prev.map((j) => (j.id === jobId ? data.job! : j)));
      }
    } catch {
      // Ignore transient resume failure
    }
  }, [isDemoMode]);

  const dismissJob = useCallback((jobId: string) => {
    dismissedIdsRef.current.add(jobId);
    setJobs((prev) => prev.filter((j) => j.id !== jobId));
  }, []);

  const clearFinishedJobs = useCallback(() => {
    setJobs((prev) =>
      prev.filter((j) => {
        const finished =
          j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled';
        if (finished) dismissedIdsRef.current.add(j.id);
        return !finished;
      })
    );
  }, []);

  return {
    jobs: jobs.map((j) =>
      commitErrors[j.id]
        ? {
            ...j,
            status: 'failed' as const,
            error: commitErrors[j.id],
          }
        : j
    ),
    hasActiveJobs,
    enqueueOutreachBatchJob,
    cancelJob,
    pauseJob,
    resumeJob,
    dismissJob,
    clearFinishedJobs,
  };
}
