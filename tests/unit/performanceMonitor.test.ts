import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calculateDomReductionPct,
  clearPerformanceSnapshots,
  getPerformanceSnapshots,
  installGlobalPerfBridge,
  recordPerformanceEntry,
  sampleLoadedChunks,
  sampleMemoryUsage,
  subscribePerformanceSnapshots,
} from '../../src/hooks/usePerformanceMonitor';

describe('performanceMonitor utilities', () => {
  beforeEach(() => {
    clearPerformanceSnapshots();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearPerformanceSnapshots();
  });

  it('calculates virtualized DOM row reduction percentages accurately', () => {
    expect(calculateDomReductionPct(undefined, 10)).toBeUndefined();
    expect(calculateDomReductionPct(0, 0)).toBeUndefined();
    expect(calculateDomReductionPct(120, 18)).toBe(85);
    expect(calculateDomReductionPct(50, 50)).toBe(0);
    expect(calculateDomReductionPct(20, 25)).toBe(0);
  });

  it('samples JS heap memory safely with Chromium performance.memory and handles null fallback', () => {
    vi.stubGlobal('performance', {
      now: () => 10,
      getEntriesByType: () => [],
    });
    expect(sampleMemoryUsage()).toEqual({
      usedHeapMB: null,
      totalHeapMB: null,
      heapLimitMB: null,
    });

    vi.stubGlobal('performance', {
      now: () => 10,
      getEntriesByType: () => [],
      memory: {
        usedJSHeapSize: 24 * 1024 * 1024,
        totalJSHeapSize: 32 * 1024 * 1024,
        jsHeapSizeLimit: 2048 * 1024 * 1024,
      },
    });
    expect(sampleMemoryUsage()).toEqual({
      usedHeapMB: 24,
      totalHeapMB: 32,
      heapLimitMB: 2048,
    });
  });

  it('summarizes deduplicated code-split JS chunks from ResourceTiming', () => {
    vi.stubGlobal('performance', {
      now: () => 10,
      getEntriesByType: () => [
        {
          name: 'https://app.example.com/assets/react-vendor-abc.js',
          initiatorType: 'script',
          encodedBodySize: 1024 * 45,
        },
        {
          name: 'https://app.example.com/assets/ContactsView-def.js?v=1',
          initiatorType: 'script',
          encodedBodySize: 1024 * 15,
        },
        {
          name: 'https://app.example.com/assets/ContactsView-def.js?v=1',
          initiatorType: 'script',
          encodedBodySize: 1024 * 10,
        },
        {
          name: 'https://app.example.com/assets/app.css',
          initiatorType: 'link',
          encodedBodySize: 8000,
        },
      ],
    });

    const sample = sampleLoadedChunks();
    expect(sample.loadedJsChunks).toBe(2);
    expect(sample.loadedJsKB).toBe(70);
    expect(sample.chunkNames).toEqual(['react-vendor-abc.js', 'ContactsView-def.js']);
  });

  it('maintains bounded 60-entry buffer, notifies subscribers, and exposes window.__VEYLO_PERF__', () => {
    const events: number[] = [];
    const unsub = subscribePerformanceSnapshots(() => {
      events.push(getPerformanceSnapshots().length);
    });

    for (let i = 0; i < 65; i++) {
      recordPerformanceEntry({
        componentName: `Comp_${i}`,
        mountMs: 1.5 + i,
        renderCount: 1,
        usedHeapMB: 22.4,
        totalHeapMB: 30,
        heapLimitMB: 2048,
        heapDeltaMB: 0.2,
        totalItems: 120,
        renderedItems: 18,
        domReductionPct: 85,
        loadedJsChunks: 3,
        loadedJsKB: 120,
      });
    }

    const snapshots = getPerformanceSnapshots();
    expect(snapshots).toHaveLength(60);
    expect(snapshots[0].componentName).toBe('Comp_5');
    expect(snapshots[59].componentName).toBe('Comp_64');
    expect(events).toHaveLength(65);

    const mockWindow = {} as Record<string, unknown>;
    vi.stubGlobal('window', mockWindow);
    installGlobalPerfBridge();

    const bridge = mockWindow.__VEYLO_PERF__ as {
      getReport: () => { entries: unknown[]; memory: unknown; chunks: unknown };
      clear: () => void;
    };
    expect(bridge).toBeDefined();
    expect(mockWindow.__KESTREL_PERF__).toBe(bridge);
    expect(bridge.getReport().entries).toHaveLength(60);

    bridge.clear();
    expect(getPerformanceSnapshots()).toHaveLength(0);
    unsub();
  });
});
