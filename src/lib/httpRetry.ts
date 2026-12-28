/**
 * Lightweight, dependency-free HTTP retry & in-flight deduplication helpers
 * for authenticated CRM requests.
 *
 * Design guarantees:
 * - Honors server `Retry-After` headers (seconds or HTTP-date) when present.
 * - Uses bounded exponential backoff with jitter on HTTP 429 only.
 * - Never retries permanent 4xx errors (400/401/403/404/409/415/422).
 * - Respects AbortSignal so workspace switches or sign-outs cancel promptly.
 * - Deduplicates concurrent identical fetches by caller-supplied key.
 */

export interface RetryAfterFetchOptions {
  /** Maximum number of retry attempts after the initial try (default: 2). */
  maxRetries?: number;
  /** Base backoff delay when no Retry-After header is present (default: 750ms). */
  baseDelayMs?: number;
  /** Maximum single wait duration to avoid hanging the UI (default: 15_000ms). */
  maxDelayMs?: number;
  /** Optional injected clock/sleep/random/fetch for deterministic unit testing. */
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomImpl?: () => number;
  nowMs?: () => number;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxDelayMs = 15_000
): number | null {
  if (!headerValue || !headerValue.trim()) return null;
  const trimmed = headerValue.trim();
  const numericSeconds = Number(trimmed);
  if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
    return Math.min(maxDelayMs, Math.max(0, Math.round(numericSeconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxDelayMs, Math.max(0, dateMs - nowMs));
  }
  return null;
}

export function computeBackoffDelayMs(
  attempt: number,
  retryAfterHeader: string | null | undefined,
  opts: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    randomImpl?: () => number;
    nowMs?: number;
  } = {}
): number {
  const maxDelayMs = opts.maxDelayMs ?? 15_000;
  const baseDelayMs = opts.baseDelayMs ?? 750;
  const rand = (opts.randomImpl ?? Math.random)();
  const serverSuggested = parseRetryAfterMs(retryAfterHeader, opts.nowMs, maxDelayMs);
  if (serverSuggested !== null && serverSuggested > 0) {
    // Small positive jitter (0..250ms) to avoid synchronized retries after window reset
    return Math.min(maxDelayMs, serverSuggested + Math.floor(rand * 250));
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.floor(rand * Math.min(500, Math.max(100, exp * 0.25)));
  return Math.min(maxDelayMs, exp + jitter);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isPermanentClientErrorStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429 && status !== 408;
}

export async function fetchWithRetryAfter(
  url: string,
  init?: RequestInit,
  options: RetryAfterFetchOptions = {}
): Promise<Response> {
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const fetchFn = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepImpl ?? defaultSleep;
  const nowFn = options.nowMs ?? Date.now;
  const maxDelayMs = options.maxDelayMs ?? 15_000;
  const signal = init?.signal ?? undefined;

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const resp = await fetchFn(url, init);
    if (resp.status !== 429 || attempt >= maxRetries) {
      return resp;
    }
    const waitMs = computeBackoffDelayMs(attempt, resp.headers.get('Retry-After'), {
      baseDelayMs: options.baseDelayMs,
      maxDelayMs,
      randomImpl: options.randomImpl,
      nowMs: nowFn(),
    });
    attempt += 1;
    await sleepFn(waitMs, signal);
  }
}

/**
 * Simple in-flight request deduplicator keyed by resource/workspace/user.
 * Multiple simultaneous callers share one Promise; entry clears on settle.
 */
export function createInFlightDeduplicator<T>() {
  const active = new Map<string, Promise<T>>();
  return {
    run(key: string, factory: () => Promise<T>): Promise<T> {
      const existing = active.get(key);
      if (existing) return existing;
      const promise = Promise.resolve()
        .then(factory)
        .finally(() => {
          if (active.get(key) === promise) {
            active.delete(key);
          }
        });
      active.set(key, promise);
      return promise;
    },
    has(key: string): boolean {
      return active.has(key);
    },
    clear(): void {
      active.clear();
    },
  };
}
