import { ComponentType, LazyExoticComponent, lazy } from 'react';
import {
  LEGACY_KESTREL_STORAGE_KEYS,
  readStorageWithLegacyFallback,
  removeStorageKeys,
  VEYLO_STORAGE_KEYS,
  writeStorageKey,
} from '../lib/browserStorage';

const CHUNK_RELOAD_GUARD_KEY = VEYLO_STORAGE_KEYS.chunkReloadGuard;
const LEGACY_CHUNK_RELOAD_GUARD_KEY = LEGACY_KESTREL_STORAGE_KEYS.chunkReloadGuard;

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
          removeStorageKeys('session', CHUNK_RELOAD_GUARD_KEY, LEGACY_CHUNK_RELOAD_GUARD_KEY);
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
        const hasReloaded =
          readStorageWithLegacyFallback(
            'session',
            CHUNK_RELOAD_GUARD_KEY,
            LEGACY_CHUNK_RELOAD_GUARD_KEY
          ) === '1';
        if (!hasReloaded) {
          writeStorageKey('session', CHUNK_RELOAD_GUARD_KEY, '1');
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
