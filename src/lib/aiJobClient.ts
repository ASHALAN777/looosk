import { getAuthRequestHeaders } from './authHeaders';
import { VEYLO_AI_BRAND_NAME, VeyloAiTaskInfo, VeyloAiTaskType } from './aiModels';

export interface AiCreditPackPublic {
  id: 'ai_5' | 'ai_10' | 'ai_15';
  name: string;
  requests: number;
  bonusRequests: number;
  priceUsd: string;
}

export interface AiStatusResponse {
  brand: string;
  available: boolean;
  globalPaused: boolean;
  workspaceAiEnabled: boolean;
  memberAiAccessEnabled: boolean;
  sharedWorkspaceWallet?: boolean;
  individualWallet?: boolean;
  role: 'company_admin' | 'company_staff';
  starterRemaining: number;
  starterTotalGranted: number;
  freeRemaining?: number;
  freeTotalGranted?: number;
  purchasedRemaining: number;
  allocatedRemaining?: number;
  availablePaidRemaining?: number;
  totalPurchased: number;
  totalUsed: number;
  availableRequests: number;
  aiRefundHold?: boolean;
  shortfallCredits?: number;
  packs: AiCreditPackPublic[];
  tasks: VeyloAiTaskInfo[];
}

export interface AiJobHistoryItem {
  event: string;
  atMs: number;
}

export type AiCreditBucketClient =
  | 'free_lifetime'
  | 'purchased_wallet'
  | 'allocated_wallet'
  | 'workspace_starter'
  | 'user_wallet';

export interface AiJobStatusResponse {
  jobId: string;
  reservationId: string;
  taskType: VeyloAiTaskType | string;
  status:
    | 'reserved'
    | 'queued'
    | 'processing'
    | 'retry_pending'
    | 'response_received'
    | 'result_persisted'
    | 'completed'
    | 'refunded'
    | 'cancelled'
    | 'outcome_unknown';
  progressEvent: string;
  bucket: AiCreditBucketClient;
  hasResult: boolean;
  resultAcknowledged: boolean;
  refunded: boolean;
  error: string | null;
  history: AiJobHistoryItem[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AiJobSubmitResponse {
  jobId: string;
  reservationId: string;
  taskType: string;
  status: string;
  progressEvent: string;
  bucket: AiCreditBucketClient;
  remainingStarterForAdmin: number | null;
  remainingWalletPurchased: number;
  deduplicated?: boolean;
}

export interface AiPersonalLedgerEntry {
  id: string;
  type: string;
  ledgerType?: string;
  bucket: string;
  delta: number;
  balanceAfter: number;
  reason?: string;
  actorUid?: string;
  counterpartyUid?: string;
  originalPurchaserUid?: string;
  paymentId?: string;
  packId?: string;
  lotId?: string;
  createdAtMs: number;
}

export interface AiHandoverPreview {
  workspaceId: string;
  sourceUid: string;
  recipientUid: string;
  eligibleCredits: number;
  excludedFreeCredits: number;
  excludedReservedCredits: number;
  excludedFrozenOrQuarantinedCredits: number;
  activeReservationCount: number;
  blocked: boolean;
  blockReason: string | null;
  status: 'ready' | 'not_applicable' | 'blocked';
  eligibleLotsSummary?: Array<{
    lotId: string;
    remainingCredits: number;
    originalPurchaserUid: string;
    paymentId: string;
    packId: string;
  }>;
}

export interface AiHandoverExecutionResult {
  ok?: boolean;
  status: 'transferred' | 'not_applicable';
  operationId: string;
  deduplicated: boolean;
  transferredCredits: number;
  sourceEligibleBalanceAfter: number;
  recipientBalanceAfter: number;
  transferredLotIds: string[];
}

export class AiJobError extends Error {
  status: number;
  code?: string;
  job?: AiJobStatusResponse;
  constructor(status: number, message: string, code?: string, job?: AiJobStatusResponse) {
    super(message);
    this.name = 'AiJobError';
    this.status = status;
    this.code = code;
    this.job = job;
  }
}

export async function fetchAiStatus(): Promise<AiStatusResponse> {
  const headers = await getAuthRequestHeaders();
  const res = await fetch('/api/ai/status', { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : `Unable to load ${VEYLO_AI_BRAND_NAME} status.`,
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as AiStatusResponse;
}

export async function fetchAiJobStatus(jobId: string): Promise<AiJobStatusResponse> {
  const headers = await getAuthRequestHeaders();
  const res = await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}`, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : `Unable to check ${VEYLO_AI_BRAND_NAME} status.`,
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as AiJobStatusResponse;
}

export async function fetchAiJobResult<T>(jobId: string): Promise<{
  jobId: string;
  taskType: string;
  result: T;
  resultSha256: string | null;
  acknowledged: boolean;
}> {
  const headers = await getAuthRequestHeaders();
  const res = await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}/result`, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : `Unable to retrieve ${VEYLO_AI_BRAND_NAME} output.`,
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as {
    jobId: string;
    taskType: string;
    result: T;
    resultSha256: string | null;
    acknowledged: boolean;
  };
}

export async function ackAiJob(jobId: string): Promise<void> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}/ack`, {
    method: 'POST',
    headers,
  }).catch(() => undefined);
}

export async function cancelAiJob(jobId: string): Promise<{
  ok: boolean;
  status: string;
  refunded: boolean;
}> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/ai/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : `Unable to cancel ${VEYLO_AI_BRAND_NAME} request.`,
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as { ok: boolean; status: string; refunded: boolean };
}

export interface SubmitAndPollOptions {
  endpoint:
    | '/api/ai/chat'
    | '/api/ai/extract-crm'
    | '/api/ai/draft-outreach'
    | '/api/ai/deal-coach'
    | '/api/ai/generate-quote'
    | '/api/ai/generate-invoice'
    | '/api/ai/batch-wrapup'
    | '/api/ai/morning-briefing'
    | '/api/ai/lead-qualification'
    | '/api/ai/csv-mapping';
  body: Record<string, unknown>;
  idempotencyKey?: string;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  autoAck?: boolean;
  signal?: AbortSignal;
  onSubmitted?: (meta: AiJobSubmitResponse) => void;
  onProgress?: (status: AiJobStatusResponse) => void;
}

export interface SubmitAndPollOutcome<T> {
  jobId: string;
  result: T;
  resultSha256: string | null;
  status: AiJobStatusResponse;
  submitMeta: AiJobSubmitResponse;
  acknowledge: () => Promise<void>;
}

const DEFAULT_POLL_MS = 650;
const MAX_WAIT_MS = 180_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function submitAndPollAiJob<T>(
  opts: SubmitAndPollOptions
): Promise<SubmitAndPollOutcome<T>> {
  const extraHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.idempotencyKey) {
    extraHeaders['Idempotency-Key'] = opts.idempotencyKey;
  }
  const headers = await getAuthRequestHeaders(extraHeaders);

  const submitRes = await fetch(opts.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(opts.body),
    signal: opts.signal,
  });
  const submitData = await submitRes.json().catch(() => ({}));

  if (!submitRes.ok) {
    throw new AiJobError(
      submitRes.status,
      typeof submitData?.error === 'string'
        ? submitData.error
        : `Unable to start ${VEYLO_AI_BRAND_NAME} request.`,
      typeof submitData?.code === 'string' ? submitData.code : undefined
    );
  }

  // Handle legacy synchronous JSON responses gracefully if a route returned 200 directly
  if (submitRes.status === 200 && !submitData?.jobId) {
    const fakeStatus: AiJobStatusResponse = {
      jobId: 'sync',
      reservationId: 'sync',
      taskType: opts.endpoint,
      status: 'completed',
      progressEvent: 'completed',
      bucket: 'user_wallet',
      hasResult: true,
      resultAcknowledged: true,
      refunded: false,
      error: null,
      history: [{ event: 'completed', atMs: Date.now() }],
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    return {
      jobId: 'sync',
      result: submitData as T,
      resultSha256: null,
      status: fakeStatus,
      submitMeta: {
        jobId: 'sync',
        reservationId: 'sync',
        taskType: opts.endpoint,
        status: 'completed',
        progressEvent: 'completed',
        bucket: 'user_wallet',
        remainingStarterForAdmin: null,
        remainingWalletPurchased: 0,
      },
      acknowledge: async () => undefined,
    };
  }

  const submitMeta = submitData as AiJobSubmitResponse;
  opts.onSubmitted?.(submitMeta);

  // Immediately emit initial progress state so the live timeline renders step 1 & 2 right away
  opts.onProgress?.({
    jobId: submitMeta.jobId,
    reservationId: submitMeta.reservationId,
    taskType: submitMeta.taskType,
    status: (submitMeta.status as AiJobStatusResponse['status']) || 'queued',
    progressEvent: submitMeta.progressEvent || 'credits_reserved',
    bucket: submitMeta.bucket,
    hasResult: false,
    resultAcknowledged: false,
    refunded: false,
    error: null,
    history: [
      { event: 'request_received', atMs: Date.now() },
      { event: submitMeta.progressEvent || 'credits_reserved', atMs: Date.now() },
    ],
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });

  const startedAt = Date.now();
  const maxWait = opts.maxWaitMs ?? MAX_WAIT_MS;
  const interval = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
  let lastStatus: AiJobStatusResponse | null = null;

  while (Date.now() - startedAt < maxWait) {
    await sleep(interval, opts.signal);
    const status = await fetchAiJobStatus(submitMeta.jobId);
    lastStatus = status;
    opts.onProgress?.(status);

    if (status.status === 'completed' && status.hasResult) {
      const resultPayload = await fetchAiJobResult<T>(submitMeta.jobId);
      const acknowledge = async () => {
        await ackAiJob(submitMeta.jobId);
      };
      if (opts.autoAck !== false) {
        await acknowledge();
      }
      return {
        jobId: submitMeta.jobId,
        result: resultPayload.result,
        resultSha256: resultPayload.resultSha256,
        status,
        submitMeta,
        acknowledge,
      };
    }

    if (status.status === 'refunded') {
      throw new AiJobError(
        502,
        status.error || `${VEYLO_AI_BRAND_NAME} could not complete this request. Your credit was refunded.`,
        'AI_JOB_REFUNDED',
        status
      );
    }

    if (status.status === 'cancelled') {
      throw new AiJobError(
        499,
        status.error || 'This Veylo AI request was cancelled. Your credit was refunded.',
        'AI_JOB_CANCELLED',
        status
      );
    }

    if (status.status === 'outcome_unknown') {
      throw new AiJobError(
        503,
        status.error ||
          'Processing status is being reconciled. Your credit has not been charged twice.',
        'AI_OUTCOME_UNKNOWN',
        status
      );
    }
  }

  throw new AiJobError(
    504,
    `${VEYLO_AI_BRAND_NAME} is still finishing your request. Please check again shortly.`,
    'AI_POLL_TIMEOUT',
    lastStatus ?? undefined
  );
}

export function formatAiTaskBalanceText(status: AiStatusResponse | null): string {
  if (!status) return 'Loading credits…';
  if (status.role === 'company_admin') {
    const freeRem = Math.max(0, Number(status.freeRemaining ?? status.starterRemaining ?? 0));
    const paidRem = Math.max(
      0,
      Number(
        status.availablePaidRemaining ??
          Number(status.purchasedRemaining || 0) + Number(status.allocatedRemaining || 0)
      )
    );
    if (freeRem > 0) {
      return `${freeRem + paidRem} left (${freeRem} free + ${paidRem} purchased)`;
    }
    return `${paidRem} AI ${paidRem === 1 ? 'request' : 'requests'} left`;
  }
  const staffRem = Math.max(
    0,
    Number(
      status.availablePaidRemaining ??
        Number(status.purchasedRemaining || 0) + Number(status.allocatedRemaining || 0)
    )
  );
  return `${staffRem} AI ${staffRem === 1 ? 'request' : 'requests'} left`;
}

export async function fetchAiPersonalLedger(): Promise<{
  uid: string;
  wallet: Record<string, unknown>;
  entries: AiPersonalLedgerEntry[];
}> {
  const headers = await getAuthRequestHeaders();
  const res = await fetch('/api/ai/me/ledger', { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'Unable to load your AI credit ledger.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return {
    uid: String(data?.uid || ''),
    wallet: (data?.wallet as Record<string, unknown>) || {},
    entries: Array.isArray(data?.entries) ? (data.entries as AiPersonalLedgerEntry[]) : [],
  };
}

export async function allocateAiCreditsToStaff(
  workspaceId: string,
  params: { staffUid: string; amount: number; reason?: string; idempotencyKey: string }
): Promise<{ ok: boolean; deduplicated?: boolean }> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/ai-wallets/allocate`, {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'Unable to allocate AI credits.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as { ok: boolean; deduplicated?: boolean };
}

export async function previewDepartureAiHandover(
  workspaceId: string,
  params: { sourceUid: string; recipientUid?: string }
): Promise<AiHandoverPreview> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/departure-batches/ai-preview`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.preview) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'Unable to preview AI credit handover.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data.preview as AiHandoverPreview;
}

export async function recordDepartureCrmVerified(
  workspaceId: string,
  params: {
    departingUid: string;
    replacementUid: string;
    operationId: string;
    manifestHash: string;
    crmIntegrityPassed: true;
  }
): Promise<{
  ok: boolean;
  deduplicated?: boolean;
  operation?: {
    operationId: string;
    stage: string;
    crmIntegrityPassed: boolean;
    crmIntegrityDigest: string | null;
  };
}> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/departure-batches/crm-verified`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string'
        ? data.error
        : 'Unable to persist verified CRM handover checkpoint.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as {
    ok: boolean;
    deduplicated?: boolean;
    operation?: {
      operationId: string;
      stage: string;
      crmIntegrityPassed: boolean;
      crmIntegrityDigest: string | null;
    };
  };
}

export async function executeDepartureAiHandover(
  workspaceId: string,
  params: {
    sourceUid: string;
    recipientUid: string;
    operationId: string;
    crmIntegrityPassed: boolean;
    reason?: string;
  }
): Promise<AiHandoverExecutionResult> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/departure-batches/ai-transfer`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'Unable to transfer AI credits during handover.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as AiHandoverExecutionResult;
}

export async function fetchWorkspaceMigrationAudit(workspaceId: string): Promise<{
  audit: Record<string, unknown>;
}> {
  const headers = await getAuthRequestHeaders();
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ai/migration-audit`,
    { headers }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'Unable to audit legacy AI wallets.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as { audit: Record<string, unknown> };
}

export async function executeWorkspaceLegacyMigration(
  workspaceId: string
): Promise<Record<string, unknown>> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ai/migrate-legacy-wallets`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmApply: true }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AiJobError(
      res.status,
      typeof data?.error === 'string' ? data.error : 'Unable to run legacy AI wallet migration.',
      typeof data?.code === 'string' ? data.code : undefined
    );
  }
  return data as Record<string, unknown>;
}
