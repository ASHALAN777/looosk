import { ComponentType, LazyExoticComponent, lazy } from 'react';

const CHUNK_RELOAD_GUARD_KEY = 'kestrel_chunk_reload_guard';

function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError/i.test(
    msg
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>
): LazyExoticComponent<T> {
  return lazy(async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const mod = await importer();
        if (typeof window !== 'undefined') {
          try {
            window.sessionStorage.removeItem(CHUNK_RELOAD_GUARD_KEY);
          } catch {
            // ignore storage errors
          }
        }
        return mod;
      } catch (err) {
        lastError = err;
        if (!isChunkLoadError(err) || attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
      }
    }

    if (isChunkLoadError(lastError) && typeof window !== 'undefined') {
      try {
        const hasReloaded = window.sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) === '1';
        if (!hasReloaded) {
          window.sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, '1');
          window.location.reload();
          return new Promise<never>(() => undefined);
        }
      } catch {
        // fall through and rethrow
      }
    }

    throw lastError;
  });
}
