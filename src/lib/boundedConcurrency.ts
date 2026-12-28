export interface BoundedConcurrencyOutcome<T> {
  index: number;
  ok: boolean;
  value?: T;
  error?: unknown;
}

export interface BoundedConcurrencyResult<T> {
  outcomes: BoundedConcurrencyOutcome<T>[];
  succeededCount: number;
  failedCount: number;
  peakInFlight: number;
}

/**
 * Executes async work across items with a hard upper bound on simultaneous in-flight tasks.
 * Never cancels sibling tasks on a single failure so per-file outcomes stay honest and resumable.
 */
export async function runWithBoundedConcurrency<TItem, TResult>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem, index: number) => Promise<TResult>
): Promise<BoundedConcurrencyResult<TResult>> {
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, Math.max(1, items.length)));
  const outcomes: BoundedConcurrencyOutcome<TResult>[] = new Array(items.length);
  let nextIndex = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let succeededCount = 0;
  let failedCount = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        const value = await worker(items[idx]!, idx);
        outcomes[idx] = { index: idx, ok: true, value };
        succeededCount += 1;
      } catch (error) {
        outcomes[idx] = { index: idx, ok: false, error };
        failedCount += 1;
      } finally {
        inFlight -= 1;
      }
    }
  };

  if (items.length > 0) {
    await Promise.all(Array.from({ length: limit }, () => runWorker()));
  }

  return {
    outcomes,
    succeededCount,
    failedCount,
    peakInFlight,
  };
}
