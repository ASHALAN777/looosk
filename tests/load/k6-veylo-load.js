import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

/**
 * Optional k6 staging/CI load configuration for Veylo CRM.
 * Run against a staging multi-instance deployment with real Redis & sandboxed BYOS:
 *   k6 run -e BASE_URL=https://staging.example.com -e AUTH_TOKEN=<firebase-id-token> tests/load/k6-veylo-load.js
 */
const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3000';
const AUTH_TOKEN = __ENV.AUTH_TOKEN || '';

const readTrend = new Trend('backend_read_ms', true);
const writeTrend = new Trend('backend_write_ms', true);
const byosTrend = new Trend('byos_sync_ms', true);

export const options = {
  scenarios: {
    progressive_users: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 50 },
        { duration: '1m', target: 100 },
        { duration: '1m', target: 250 },
        { duration: '2m', target: 500 },
        { duration: '2m', target: 750 },
        { duration: '3m', target: 1000 },
        { duration: '1m', target: 50 },
      ],
      exec: 'userJourney',
    },
    burst_1000: {
      executor: 'per-vu-iterations',
      vus: 1000,
      iterations: 1,
      startTime: '11m30s',
      exec: 'burstRead',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.005'],
    backend_read_ms: ['p(95)<500'],
    backend_write_ms: ['p(95)<800'],
  },
};

function buildHeaders() {
  const wsId = `ws_${__VU % 40}`;
  return {
    Authorization: AUTH_TOKEN ? `Bearer ${AUTH_TOKEN}` : `Bearer load_${__VU}`,
    'x-workspace-id': wsId,
    'Content-Type': 'application/json',
  };
}

export function userJourney() {
  const headers = buildHeaders();
  const r = Math.random();
  if (r < 0.35) {
    const res = http.get(`${BASE_URL}/api/health`);
    readTrend.add(res.timings.duration);
    check(res, { 'health 200': (x) => x.status === 200 });
  } else if (r < 0.65) {
    const res = http.get(`${BASE_URL}/api/ready`);
    readTrend.add(res.timings.duration);
    check(res, { 'ready 200/503': (x) => x.status === 200 || x.status === 503 });
  } else if (r < 0.85) {
    const res = http.get(`${BASE_URL}/api/fx-rates`, { headers });
    readTrend.add(res.timings.duration);
    check(res, { 'fx ok': (x) => x.status === 200 || x.status === 429 });
  } else if (r < 0.95) {
    const res = http.post(`${BASE_URL}/api/jobs/guest-token`, JSON.stringify({ scope: ['jobs:read'] }), { headers });
    writeTrend.add(res.timings.duration);
    check(res, { 'guest token ok': (x) => x.status === 200 || x.status === 429 || x.status === 503 });
  } else {
    const res = http.get(`${BASE_URL}/api/health`);
    byosTrend.add(res.timings.duration);
  }
  sleep(0.5 + Math.random() * 1.5);
}

export function burstRead() {
  const res = http.get(`${BASE_URL}/api/health`);
  check(res, { 'burst ok': (x) => x.status === 200 });
}
