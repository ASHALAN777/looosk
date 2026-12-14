import { performance } from 'node:perf_hooks';

const BASE_URL = process.env.LOAD_TARGET_URL || 'http://localhost:3000';
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY || 100);
const TOTAL_HEALTH_REQUESTS = Number(process.env.LOAD_TOTAL_REQUESTS || 300);

async function runBurst(name, count, concurrency, fn) {
  const latencies = [];
  const statuses = new Map();
  let nextIndex = 0;

  const startAll = performance.now();

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= count) break;
      const t0 = performance.now();
      try {
        const res = await fn(idx);
        statuses.set(res.status, (statuses.get(res.status) || 0) + 1);
      } catch {
        statuses.set('ERR', (statuses.get('ERR') || 0) + 1);
      } finally {
        latencies.push(performance.now() - t0);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => worker()));
  const elapsedMs = performance.now() - startAll;

  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
  const p99 = latencies[Math.floor(latencies.length * 0.99)] || 0;
  const rps = (count / Math.max(1, elapsedMs)) * 1000;

  console.log(`\n[${name}] ${count} requests @ concurrency=${concurrency}`);
  console.log(`  Total time: ${elapsedMs.toFixed(1)} ms (${rps.toFixed(1)} req/s)`);
  console.log(`  Latency p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms`);
  console.log(`  Status codes:`, Object.fromEntries(statuses.entries()));
  return statuses;
}

async function main() {
  console.log(`Running load & rate-limit burst benchmark against ${BASE_URL}`);

  const readyRes = await fetch(`${BASE_URL}/api/ready`);
  const readyJson = await readyRes.json();
  console.log('Readiness probe:', readyJson);

  await runBurst('Health Probe Burst (Rate Limit Verification)', TOTAL_HEALTH_REQUESTS, CONCURRENCY, () =>
    fetch(`${BASE_URL}/api/health`)
  );

  await runBurst('AI Guardrail Burst (Validation + Rate Limit)', 50, 25, () =>
    fetch(`${BASE_URL}/api/ai/generate-quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '' }),
    })
  );
}

main().catch((err) => {
  console.error('Load check failed:', err);
  process.exit(1);
});
