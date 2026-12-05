// k6 load-test template. /load-test adapts the TODO parts to the actual API.
// Run: make load   (app must be running; BASE_URL defaults to host.docker.internal:8080)
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

export const options = {
  scenarios: {
    // Normal mixed traffic, ramping up.
    mixed: {
      executor: 'ramping-vus',
      stages: [
        { duration: '15s', target: 20 },
        { duration: '30s', target: 50 },
        { duration: '15s', target: 0 },
      ],
      exec: 'mixed',
    },
    // Race detector: many VUs writing to the SAME record at once.
    contention: {
      executor: 'constant-vus',
      vus: 30,
      duration: '20s',
      startTime: '60s',
      exec: 'contention',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
    checks: ['rate>0.99'],
  },
};

// Runs once: create a user + shared resource, hand tokens to VUs.
export function setup() {
  const email = `load_${Date.now()}@example.test`;
  const password = 'LoadTest123!';
  // TODO: adjust paths/fields to the spec.
  http.post(`${BASE}/auth/register`, JSON.stringify({ email, password }), { headers: JSON_HEADERS });
  const res = http.post(`${BASE}/auth/login`, JSON.stringify({ email, password }), { headers: JSON_HEADERS });
  const token = res.json('token') || res.json('accessToken');
  const auth = { headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` } };
  // TODO: create the shared resource used by `contention`, return its id.
  return { auth, sharedId: null };
}

export function mixed(data) {
  // TODO: ~70% reads, ~30% writes on the main resources.
  const r = http.get(`${BASE}/health`, data.auth);
  check(r, { 'health 200': (x) => x.status === 200 });
  sleep(0.2);
}

export function contention(data) {
  // TODO: hit a write endpoint on data.sharedId; afterwards verify integrity with load/verify.sql.
  const r = http.get(`${BASE}/health`, data.auth);
  check(r, { 'no 5xx': (x) => x.status < 500 });
}
