import { useEffect, useRef } from 'react';
import {
  LEGACY_KESTREL_STORAGE_KEYS,
  readStorageWithLegacyFallback,
  removeStorageKeys,
  VEYLO_STORAGE_KEYS,
  writeStorageKey,
} from '../lib/browserStorage';

export interface MemorySample {
  usedHeapMB: number | null;
  totalHeapMB: number | null;
  heapLimitMB: number | null;
}

export interface ChunkSample {
  loadedJsChunks: number;
  loadedJsKB: number;
  chunkNames: string[];
}

export interface PerformanceMetricEntry {
  id: string;
  componentName: string;
  mountMs: number;
  renderCount: number;
  usedHeapMB: number | null;
  totalHeapMB: number | null;
  heapLimitMB: number | null;
  heapDeltaMB: number | null;
  totalItems?: number;
  renderedItems?: number;
  domReductionPct?: number;
  loadedJsChunks: number;
  loadedJsKB: number;
  timestamp: string;
}

export interface PerformanceMonitorOptions {
  totalItems?: number;
  renderedItems?: number;
  logToConsole?: boolean;
}

interface PerformanceMemoryLike {
  usedJSHeapSize?: number;
  totalJSHeapSize?: number;
  jsHeapSizeLimit?: number;
}

const MAX_ENTRIES = 60;
const SESSION_STORAGE_KEY = VEYLO_STORAGE_KEYS.perfMetrics;
const LEGACY_SESSION_STORAGE_KEY = LEGACY_KESTREL_STORAGE_KEYS.perfMetrics;

const memoryEntries: PerformanceMetricEntry[] = [];
const listeners = new Set<() => void>();
let entrySeq = 0;

function isTestEnv(): boolean {
  try {
    return (
      typeof process !== 'undefined' &&
      (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test')
    );
  } catch {
    return false;
  }
}

function toMB(bytes: number | undefined): number | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

export function sampleMemoryUsage(): MemorySample {
  if (typeof performance === 'undefined') {
    return { usedHeapMB: null, totalHeapMB: null, heapLimitMB: null };
  }
  const mem = (performance as Performance & { memory?: PerformanceMemoryLike }).memory;
  if (!mem) {
    return { usedHeapMB: null, totalHeapMB: null, heapLimitMB: null };
  }
  return {
    usedHeapMB: toMB(mem.usedJSHeapSize),
    totalHeapMB: toMB(mem.totalJSHeapSize),
    heapLimitMB: toMB(mem.jsHeapSizeLimit),
  };
}

export function sampleLoadedChunks(): ChunkSample {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return { loadedJsChunks: 0, loadedJsKB: 0, chunkNames: [] };
  }
  try {
    const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    const jsEntries = resources.filter((entry) => {
      const name = entry.name || '';
      return /\.m?js($|\?)/i.test(name) || entry.initiatorType === 'script';
    });

    const chunkNames: string[] = [];
    let totalBytes = 0;
    for (const item of jsEntries) {
      const cleanName = (item.name || '').split('?')[0].split('/').pop() || 'chunk';
      if (!chunkNames.includes(cleanName)) {
        chunkNames.push(cleanName);
      }
      const size = item.encodedBodySize || item.transferSize || item.decodedBodySize || 0;
      if (Number.isFinite(size) && size > 0) {
        totalBytes += size;
      }
    }

    return {
      loadedJsChunks: chunkNames.length,
      loadedJsKB: Number((totalBytes / 1024).toFixed(1)),
      chunkNames,
    };
  } catch {
    return { loadedJsChunks: 0, loadedJsKB: 0, chunkNames: [] };
  }
}

let persistenceDisabled = false;

export function setPerformancePersistenceDisabled(disabled: boolean): void {
  persistenceDisabled = disabled;
}

function hydrateFromSession(): void {
  if (persistenceDisabled || memoryEntries.length > 0 || typeof window === 'undefined') return;
  try {
    const raw = readStorageWithLegacyFallback(
      'session',
      SESSION_STORAGE_KEY,
      LEGACY_SESSION_STORAGE_KEY
    );
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed.slice(-MAX_ENTRIES)) {
        if (item && typeof item.componentName === 'string' && typeof item.mountMs === 'number') {
          memoryEntries.push(item as PerformanceMetricEntry);
        }
      }
    }
  } catch {
    // Ignore sessionStorage parse/availability errors
  }
}

function persistToSession(): void {
  if (persistenceDisabled || typeof window === 'undefined') return;
  writeStorageKey(
    'session',
    SESSION_STORAGE_KEY,
    JSON.stringify(memoryEntries.slice(-MAX_ENTRIES))
  );
}

function notifyListeners(): void {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function recordPerformanceEntry(entry: Omit<PerformanceMetricEntry, 'id' | 'timestamp'>): PerformanceMetricEntry {
  hydrateFromSession();
  const fullEntry: PerformanceMetricEntry = {
    ...entry,
    id: `perf_${Date.now().toString(36)}_${++entrySeq}`,
    timestamp: new Date().toISOString(),
  };

  // Replace latest virtualization entry for the same component if only row counts updated,
  // or append new mount snapshot up to MAX_ENTRIES.
  memoryEntries.push(fullEntry);
  if (memoryEntries.length > MAX_ENTRIES) {
    memoryEntries.splice(0, memoryEntries.length - MAX_ENTRIES);
  }

  persistToSession();
  notifyListeners();
  return fullEntry;
}

export function getPerformanceSnapshots(): PerformanceMetricEntry[] {
  hydrateFromSession();
  return [...memoryEntries];
}

export function clearPerformanceSnapshots(): void {
  memoryEntries.length = 0;
  removeStorageKeys('session', SESSION_STORAGE_KEY, LEGACY_SESSION_STORAGE_KEY);
  notifyListeners();
}

export function subscribePerformanceSnapshots(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

interface GlobalPerfBridgeApi {
  getReport: () => {
    entries: PerformanceMetricEntry[];
    memory: MemorySample;
    chunks: ChunkSample;
  };
  printSummary: () => void;
  clear: () => void;
}

export function installGlobalPerfBridge(): void {
  if (typeof window === 'undefined') return;
  const win = window as Window & {
    __VEYLO_PERF__?: GlobalPerfBridgeApi;
    __KESTREL_PERF__?: GlobalPerfBridgeApi;
  };

  if (!win.__VEYLO_PERF__) {
    const bridge: GlobalPerfBridgeApi = {
      getReport: () => ({
        entries: getPerformanceSnapshots(),
        memory: sampleMemoryUsage(),
        chunks: sampleLoadedChunks(),
      }),
      printSummary: () => {
        const entries = getPerformanceSnapshots();
        const mem = sampleMemoryUsage();
        const chunks = sampleLoadedChunks();
        console.info('[Veylo Perf Summary]', {
          entriesCount: entries.length,
          usedHeapMB: mem.usedHeapMB,
          loadedJsChunks: chunks.loadedJsChunks,
          loadedJsKB: chunks.loadedJsKB,
        });
        if (typeof console.table === 'function' && entries.length > 0) {
          console.table(
            entries.map((e) => ({
              component: e.componentName,
              mountMs: e.mountMs,
              heapMB: e.usedHeapMB,
              heapDeltaMB: e.heapDeltaMB,
              renderedRows: e.renderedItems ?? '-',
              totalRows: e.totalItems ?? '-',
              domSavedPct: e.domReductionPct !== undefined ? `${e.domReductionPct}%` : '-',
              jsChunks: e.loadedJsChunks,
            }))
          );
        }
      },
      clear: () => {
        clearPerformanceSnapshots();
      },
    };
    win.__VEYLO_PERF__ = bridge;
    if (!win.__KESTREL_PERF__) {
      win.__KESTREL_PERF__ = bridge;
    }
  }
}

export function calculateDomReductionPct(totalItems?: number, renderedItems?: number): number | undefined {
  if (
    typeof totalItems !== 'number' ||
    typeof renderedItems !== 'number' ||
    totalItems <= 0
  ) {
    return undefined;
  }
  const saved = Math.max(0, totalItems - renderedItems);
  return Number(((saved / totalItems) * 100).toFixed(1));
}

/**
 * Lightweight, zero-rerender performance hook measuring mount duration, JS heap footprint,
 * code-split script chunks, and virtualized DOM row savings.
 */
export function usePerformanceMonitor(
  componentName: string,
  options: PerformanceMonitorOptions = {}
): void {
  const { totalItems, renderedItems, logToConsole } = options;

  const mountStartRef = useRef<number>(
    typeof performance !== 'undefined' ? performance.now() : Date.now()
  );
  const initialHeapRef = useRef<number | null>(sampleMemoryUsage().usedHeapMB);
  const renderCountRef = useRef(0);
  const mountedRef = useRef(false);
  const mountDurationRef = useRef<number>(0);
  const lastLoggedTotalRef = useRef<number | undefined>(undefined);

  renderCountRef.current += 1;

  const shouldLog = logToConsole ?? !isTestEnv();

  useEffect(() => {
    installGlobalPerfBridge();
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const mountMs = Math.max(0.01, Number((now - mountStartRef.current).toFixed(2)));
    mountDurationRef.current = mountMs;
    mountedRef.current = true;

    const mem = sampleMemoryUsage();
    const chunks = sampleLoadedChunks();
    const heapDeltaMB =
      mem.usedHeapMB !== null && initialHeapRef.current !== null
        ? Number((mem.usedHeapMB - initialHeapRef.current).toFixed(2))
        : null;
    const domReductionPct = calculateDomReductionPct(totalItems, renderedItems);

    const recorded = recordPerformanceEntry({
      componentName,
      mountMs,
      renderCount: renderCountRef.current,
      usedHeapMB: mem.usedHeapMB,
      totalHeapMB: mem.totalHeapMB,
      heapLimitMB: mem.heapLimitMB,
      heapDeltaMB,
      totalItems,
      renderedItems,
      domReductionPct,
      loadedJsChunks: chunks.loadedJsChunks,
      loadedJsKB: chunks.loadedJsKB,
    });

    lastLoggedTotalRef.current = totalItems;

    if (shouldLog) {
      const heapLabel = mem.usedHeapMB !== null ? `${mem.usedHeapMB} MB` : 'n/a';
      const virtLabel =
        totalItems !== undefined && renderedItems !== undefined
          ? ` | DOM rows: ${renderedItems}/${totalItems} (${domReductionPct ?? 0}% saved)`
          : '';
      console.info(
        `[Veylo Perf] ${componentName} mounted in ${recorded.mountMs}ms | Heap: ${heapLabel} | JS chunks: ${chunks.loadedJsChunks}${virtLabel}`
      );
    }
    // Intentionally run once on mount; virtualization dataset updates handled below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [componentName]);

  useEffect(() => {
    if (!mountedRef.current) return;
    if (typeof totalItems !== 'number' || typeof renderedItems !== 'number') return;
    if (lastLoggedTotalRef.current === totalItems) return;

    // Only record subsequent virtualization snapshots when dataset count changes meaningfully (>= 10 rows)
    const prevTotal = lastLoggedTotalRef.current ?? 0;
    if (Math.abs(totalItems - prevTotal) < 10) return;

    lastLoggedTotalRef.current = totalItems;
    const mem = sampleMemoryUsage();
    const chunks = sampleLoadedChunks();
    const domReductionPct = calculateDomReductionPct(totalItems, renderedItems);
    const heapDeltaMB =
      mem.usedHeapMB !== null && initialHeapRef.current !== null
        ? Number((mem.usedHeapMB - initialHeapRef.current).toFixed(2))
        : null;

    recordPerformanceEntry({
      componentName,
      mountMs: mountDurationRef.current || 0.01,
      renderCount: renderCountRef.current,
      usedHeapMB: mem.usedHeapMB,
      totalHeapMB: mem.totalHeapMB,
      heapLimitMB: mem.heapLimitMB,
      heapDeltaMB,
      totalItems,
      renderedItems,
      domReductionPct,
      loadedJsChunks: chunks.loadedJsChunks,
      loadedJsKB: chunks.loadedJsKB,
    });

    if (shouldLog) {
      const heapLabel = mem.usedHeapMB !== null ? `${mem.usedHeapMB} MB` : 'n/a';
      console.info(
        `[Veylo Perf] ${componentName} dataset updated: ${renderedItems}/${totalItems} DOM rows (${domReductionPct ?? 0}% saved) | Heap: ${heapLabel}`
      );
    }
  }, [componentName, totalItems, renderedItems, shouldLog]);
}
