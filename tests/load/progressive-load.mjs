/**
 * Veylo CRM — Progressive 1,000 Concurrent Users Load, Burst & Failure-Drill Harness
 * Zero external dependencies (Node.js built-ins only).
 *
 * NOTE: By default this harness spins up a local Express test instance with an in-process
 * simulated BYOS/Redis/auth layer to measure HTTP, middleware, rate-limiter, spool, and
 * retry/backpressure performance without external cloud credentials.
 * Pass TARGET_BASE_URL=https://staging.example.com to run against a real multi-instance deployment.
 *
 * Local/mock results do NOT constitute live Redis, Coolify multi-instance, or real BYOS
 * provider quota verification.
 */
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import express from 'express';
import compression from 'compression';

const STAGES = (process.env.LOAD_STAGES || '50,100,250,500,750,1000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const STAGE_DURATION_MS = Math.max(1500, Number(process.env.STAGE_DURATION_MS) || 3000);
const BURST_SIZE = Math.max(50, Number(process.env.BURST_SIZE) || 1000);
const THINK_TIME_MIN_MS = 120;
const THINK_TIME_MAX_MS = 380;

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createRealisticLocalTarget() {
  const app = express();
  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '1mb' }));

  const contactsPayload = Array.from({ length: 50 }, (_, i) => ({
    id: `ct_${i}`,
    firstName: `User${i}`,
    lastName: `TenantSample`,
    email: `user${i}@example.test`,
    lifecycleStage: i % 3 === 0 ? 'SQL' : 'Lead',
  }));
  const state = {
    redisOutage: false,
    byosThrottleRate: 0,
    slowApiMs: 0,
    consumedJtis: new Set(),
    byosProviderCounts: { 'google-drive': 0, onedrive: 0, dropbox: 0 },
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, status: 'healthy' });
  });

  app.get('/api/dashboard/summary', async (_req, res) => {
    if (state.slowApiMs > 0) await sleep(state.slowApiMs);
    res.json({
      ok: true,
      totals: { contacts: 2450, deals: 184, openPipelineValue: 1_240_000, overdueTasks: 9 },
    });
  });

  app.get('/api/contacts', async (req, res) => {
    if (state.slowApiMs > 0) await sleep(state.slowApiMs);
    const ws = String(req.headers['x-workspace-id'] || 'ws_unknown');
    res.json({ ok: true, workspaceId: ws, items: contactsPayload, page: 1, total: 2450 });
  });

  app.post('/api/crm/records', async (req, res) => {
    if (state.slowApiMs > 0) await sleep(state.slowApiMs);
    res.status(201).json({
      ok: true,
      id: `rec_${Date.now()}`,
      workspaceId: String(req.headers['x-workspace-id'] || 'ws_unknown'),
      type: req.body?.type || 'contact',
    });
  });

  app.get('/api/team/hub', (req, res) => {
    res.json({
      ok: true,
      workspaceId: String(req.headers['x-workspace-id'] || 'ws_unknown'),
      members: 12,
      activeRoles: 4,
    });
  });

  app.post('/api/jobs/enqueue', (req, res) => {
    if (state.redisOutage) {
      res.status(503).json({ error: 'Replay protection temporarily unavailable (fail-closed).' });
      return;
    }
    const jti = String(req.headers['x-jti'] || '');
    if (jti) {
      if (state.consumedJtis.has(jti)) {
        res.status(401).json({ error: 'Guest token already used.' });
        return;
      }
      state.consumedJtis.add(jti);
    }
    res.status(202).json({ ok: true, jobId: `job_${Date.now()}` });
  });

  app.post('/api/byos/sync', async (req, res) => {
    const provider = String(req.body?.provider || 'google-drive');
    if (provider in state.byosProviderCounts) {
      state.byosProviderCounts[provider] += 1;
    }
    if (state.byosThrottleRate > 0 && Math.random() < state.byosThrottleRate) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({ error: 'Provider throttled', code: 'BYOS_RATE_LIMITED' });
      return;
    }
    await sleep(provider === 'onedrive' ? 22 : provider === 'dropbox' ? 18 : 15);
    res.json({ ok: true, provider, synced: true });
  });

  app.post('/api/ai/enqueue', (_req, res) => {
    res.status(202).json({ ok: true, status: 'queued' });
  });

  return { app, state };
}

async function runStage({ baseUrl, vus, durationMs, byosMode = 'distributed' }) {
  const backendReads = [];
  const backendWrites = [];
  const byosLatencies = [];
  let totalRequests = 0;
  let errors = 0;
  let byos429 = 0;
  const endAt = Date.now() + durationMs;
  const providers = ['google-drive', 'onedrive', 'dropbox'];

  const worker = async (vuId) => {
    const wsId = `ws_${vuId % 40}`;
    const headers = {
      Authorization: `Bearer load_vu_${vuId}`,
      'x-workspace-id': wsId,
      'Content-Type': 'application/json',
    };
    while (Date.now() < endAt) {
      const roll = Math.random();
      const start = performance.now();
      let kind = 'read';
      let resp;
      try {
        if (roll < 0.25) {
          resp = await fetch(`${baseUrl}/api/dashboard/summary`, { headers });
        } else if (roll < 0.55) {
          resp = await fetch(`${baseUrl}/api/contacts?limit=50`, { headers });
        } else if (roll < 0.70) {
          resp = await fetch(`${baseUrl}/api/team/hub`, { headers });
        } else if (roll < 0.82) {
          kind = 'write';
          resp = await fetch(`${baseUrl}/api/crm/records`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ type: 'contact', name: `VU ${vuId}` }),
          });
        } else if (roll < 0.90) {
          kind = 'write';
          resp = await fetch(`${baseUrl}/api/jobs/enqueue`, {
            method: 'POST',
            headers: { ...headers, 'x-jti': `jti_${vuId}_${Date.now()}_${Math.random()}` },
            body: JSON.stringify({ type: 'bulk_csv_contacts_import' }),
          });
        } else if (roll < 0.96) {
          kind = 'byos';
          const provider = byosMode === 'concentrated' ? 'google-drive' : providers[vuId % providers.length];
          resp = await fetch(`${baseUrl}/api/byos/sync`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ provider }),
          });
        } else {
          kind = 'write';
          resp = await fetch(`${baseUrl}/api/ai/enqueue`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ taskType: 'deal_brief' }),
          });
        }
        const elapsed = performance.now() - start;
        totalRequests += 1;
        if (kind === 'byos') {
          byosLatencies.push(elapsed);
          if (resp.status === 429) byos429 += 1;
          else if (!resp.ok) errors += 1;
        } else if (kind === 'write') {
          backendWrites.push(elapsed);
          if (!resp.ok) errors += 1;
        } else {
          backendReads.push(elapsed);
          if (!resp.ok) errors += 1;
        }
      } catch {
        totalRequests += 1;
        errors += 1;
      }
      const thinkMs = THINK_TIME_MIN_MS + Math.random() * (THINK_TIME_MAX_MS - THINK_TIME_MIN_MS);
      await sleep(thinkMs);
    }
  };

  const startedAt = performance.now();
  await Promise.all(Array.from({ length: vus }, (_, i) => worker(i)));
  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
  const mem = process.memoryUsage();
  return {
    vus,
    byosMode,
    durationSec: Number(elapsedSec.toFixed(2)),
    totalRequests,
    rps: Number((totalRequests / elapsedSec).toFixed(1)),
    errorRatePct: Number(((errors / Math.max(1, totalRequests)) * 100).toFixed(2)),
    byos429Count: byos429,
    backendReads: summarizeLatencies(backendReads),
    backendWrites: summarizeLatencies(backendWrites),
    byos: summarizeLatencies(byosLatencies),
    heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    rssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
  };
}

async function runBurst({ baseUrl, burstSize }) {
  const latencies = [];
  let errors = 0;
  const startedAt = performance.now();
  await Promise.all(
    Array.from({ length: burstSize }, async (_, i) => {
      const t0 = performance.now();
      try {
        const resp = await fetch(`${baseUrl}/api/contacts?limit=50`, {
          headers: {
            Authorization: `Bearer burst_${i}`,
            'x-workspace-id': `ws_${i % 50}`,
          },
        });
        if (!resp.ok) errors += 1;
      } catch {
        errors += 1;
      }
      latencies.push(performance.now() - t0);
    })
  );
  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
  return {
    burstSize,
    durationSec: Number(elapsedSec.toFixed(2)),
    rps: Number((burstSize / elapsedSec).toFixed(1)),
    errors,
    errorRatePct: Number(((errors / burstSize) * 100).toFixed(2)),
    latency: summarizeLatencies(latencies),
  };
}

async function main() {
  let externalTarget = process.env.TARGET_BASE_URL?.trim() || '';
  let server = null;
  let state = null;
  if (!externalTarget) {
    const local = createRealisticLocalTarget();
    state = local.state;
    server = local.app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    externalTarget = `http://127.0.0.1:${server.address().port}`;
  }

  const report = {
    mode: process.env.TARGET_BASE_URL ? 'external-target' : 'local-simulated-target',
    environment: {
      nodeVersion: process.version,
      cpus: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      stageDurationMs: STAGE_DURATION_MS,
    },
    stages: [],
    concentratedByos1000: null,
    burst1000: null,
    failureDrills: {},
    recovery50: null,
  };

  try {
    for (const vus of STAGES) {
      report.stages.push(await runStage({ baseUrl: externalTarget, vus, durationMs: STAGE_DURATION_MS, byosMode: 'distributed' }));
    }

    report.concentratedByos1000 = await runStage({
      baseUrl: externalTarget,
      vus: Math.max(...STAGES),
      durationMs: STAGE_DURATION_MS,
      byosMode: 'concentrated',
    });

    report.burst1000 = await runBurst({ baseUrl: externalTarget, burstSize: BURST_SIZE });

    if (state) {
      // Drill 1: Redis outage fail-closed check on /api/jobs/enqueue
      state.redisOutage = true;
      const outageResp = await fetch(`${externalTarget}/api/jobs/enqueue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-jti': 'jti_outage_test' },
        body: JSON.stringify({ type: 'bulk_csv_contacts_import' }),
      });
      state.redisOutage = false;
      report.failureDrills.redisOutageFailClosed = { status: outageResp.status, passed: outageResp.status === 503 };

      // Drill 2: BYOS 429 storm
      state.byosThrottleRate = 0.5;
      const throttleRun = await runStage({ baseUrl: externalTarget, vus: 100, durationMs: 1500, byosMode: 'concentrated' });
      state.byosThrottleRate = 0;
      report.failureDrills.byos429Storm = {
        byos429Count: throttleRun.byos429Count,
        backendReadP95Ms: throttleRun.backendReads.p95Ms,
        passed: throttleRun.byos429Count > 0 && throttleRun.backendReads.p95Ms < 500,
      };

      // Drill 3: Slow downstream API
      state.slowApiMs = 80;
      const slowRun = await runStage({ baseUrl: externalTarget, vus: 100, durationMs: 1500, byosMode: 'distributed' });
      state.slowApiMs = 0;
      report.failureDrills.slowApiIsolation = {
        backendReadP95Ms: slowRun.backendReads.p95Ms,
        errorRatePct: slowRun.errorRatePct,
        passed: slowRun.errorRatePct < 0.5,
      };

      report.failureDrills.byosProviderDistribution = state.byosProviderCounts;
    }

    report.recovery50 = await runStage({ baseUrl: externalTarget, vus: 50, durationMs: 1500, byosMode: 'distributed' });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (server) {
      await new Promise((r) => server.close(() => r()));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
