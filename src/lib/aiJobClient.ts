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
  role: 'company_admin' | 'company_staff';
  starterRemaining: number;
  starterTotalGranted: number;
  purchasedRemaining: number;
  totalPurchased: number;
  totalUsed: number;
  availableRequests: number;
  packs: AiCreditPackPublic[];
  tasks: VeyloAiTaskInfo[];
}

export interface AiJobHistoryItem {
  event: string;
  atMs: number;
}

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
  bucket: 'workspace_starter' | 'user_wallet';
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
  bucket: 'workspace_starter' | 'user_wallet';
  remainingStarterForAdmin: number | null;
  remainingWalletPurchased: number;
  deduplicated?: boolean;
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
  if (status.role === 'company_admin' && status.starterRemaining > 0) {
    const total = status.starterRemaining + status.purchasedRemaining;
    return `${total} left (${status.starterRemaining} free starter)`;
  }
  return `${status.availableRequests} AI ${status.availableRequests === 1 ? 'request' : 'requests'} left`;
}
