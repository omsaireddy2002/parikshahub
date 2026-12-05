// k6 load test: result lookups (POST /results/lookup) with real roll numbers.
//
// setup() fetches a random sample of published candidates (roll number + date
// of birth) from the results service's internal endpoint. Each virtual user
// then looks up random candidates as fast as it can; 10% of requests use a
// wrong date of birth (typos happen on result day) and must get a 404.
//
// Env: RESULTS_URL, INTERNAL_TOKEN, VUS, DURATION, SOURCE ("redis" or "db":
// "db" sends x-results-source: db, honoured only with ENABLE_DEV_ROUTES, to
// measure the database fallback path).
import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';

const BASE = __ENV.RESULTS_URL || 'http://results:3000';
const SOURCE = __ENV.SOURCE || 'redis';
const unexpected = new Rate('unexpected_responses');

export const options = {
  vus: Number(__ENV.VUS || 50),
  duration: __ENV.DURATION || '20s',
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const r = http.get(`${BASE}/internal/results/sample?n=5000`, { headers: { 'x-internal-token': __ENV.INTERNAL_TOKEN } , responseType: 'text' });
  if (r.status !== 200) throw new Error(`could not fetch sample: ${r.status} ${r.body}`);
  return JSON.parse(r.body).candidates;
}

export default function (candidates) {
  const c = candidates[Math.floor(Math.random() * candidates.length)];
  const wrongDob = Math.random() < 0.1;
  const body = JSON.stringify({ rollNumber: c.rollNumber, dateOfBirth: wrongDob ? '1900-01-01' : c.dateOfBirth });
  // The load generator is one IP; it sends the internal token so the per-IP rate limit
  // (which protects real users) does not cap the measurement.
  const headers = { 'content-type': 'application/json', 'x-internal-token': __ENV.INTERNAL_TOKEN };
  if (SOURCE === 'db') headers['x-results-source'] = 'db';
  const res = http.post(`${BASE}/results/lookup`, body, { headers });
  // A 200 must carry a published result (not 'not published yet').
  const ok = wrongDob ? res.status === 404 : res.status === 200 && res.body.indexOf('"published":true') >= 0;
  unexpected.add(!ok);
  check(res, { 'expected status': () => ok });
}

export function handleSummary(data) {
  const m = data.metrics;
  const d = m.http_req_duration.values;
  const line = [
    SOURCE.padEnd(6),
    String(options.vus).padStart(5),
    String(Math.round(m.http_reqs.values.rate)).padStart(8),
    d['p(50)'].toFixed(1).padStart(8),
    d['p(95)'].toFixed(1).padStart(8),
    d['p(99)'].toFixed(1).padStart(8),
    d.max.toFixed(0).padStart(8),
    ((m.unexpected_responses ? m.unexpected_responses.values.rate : 0) * 100).toFixed(2).padStart(7) + '%',
    String(m.http_reqs.values.count).padStart(9),
  ].join(' ');
  return { stdout: line + '\n' };
}
