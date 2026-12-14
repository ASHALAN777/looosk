import { describe, expect, it } from 'vitest';
import { createRateLimiter } from '../../src/lib/rateLimiter';

describe('SlidingWindowRateLimiter', () => {
  it('enforces sliding window limits and expires old requests', async () => {
    const limiter = createRateLimiter({
      namespace: 'unit-test',
      windowMs: 1000,
      maxRequests: 3,
      maxMemoryBuckets: 50,
    });

    const t0 = 1_000_000;
    const r1 = await limiter.check('10.0.0.1', t0);
    const r2 = await limiter.check('10.0.0.1', t0 + 100);
    const r3 = await limiter.check('10.0.0.1', t0 + 200);
    const r4 = await limiter.check('10.0.0.1', t0 + 300);

    expect(r1.allowed).toBe(true);
    expect(r1.remaining).toBe(2);
    expect(r2.allowed).toBe(true);
    expect(r2.remaining).toBe(1);
    expect(r3.allowed).toBe(true);
    expect(r3.remaining).toBe(0);

    expect(r4.allowed).toBe(false);
    expect(r4.remaining).toBe(0);
    expect(r4.retryAfterSec).toBeGreaterThanOrEqual(1);

    // Advance past windowMs from first request
    const r5 = await limiter.check('10.0.0.1', t0 + 1001);
    expect(r5.allowed).toBe(true);
    expect(r5.backend).toBe('memory');
  });

  it('caps in-memory buckets with LRU eviction to protect memory under high concurrency', async () => {
    const limiter = createRateLimiter({
      namespace: 'lru-cap',
      windowMs: 60_000,
      maxRequests: 10,
      maxMemoryBuckets: 25,
    });

    const now = 2_000_000;
    for (let i = 0; i < 60; i++) {
      await limiter.check(`ip-${i}`, now + i);
    }

    expect(limiter.getActiveMemoryBucketCount()).toBeLessThanOrEqual(25);
  });
});
