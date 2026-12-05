import { beforeAll, describe, expect, it } from 'vitest';
import { endpointsFromEnv } from '../src/client';
import { makeApplicant, Rng } from '../src/random';

/**
 * Authorisation across every service, end to end against the live platform:
 * real logins from the identity service, real routes.
 *  - a candidate cannot read another candidate's data in any service (ids swapped);
 *  - every protected route rejects a missing or invalid token;
 *  - each role is limited to its own actions; the helpdesk never gets a photo.
 */
const urls = { ...endpointsFromEnv(), identity: process.env.IDENTITY_URL ?? 'http://localhost:3005' };
const internal = { 'x-internal-token': urls.internalToken };

async function req(method: string, url: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(username: string, password: string): Promise<string> {
  const r = await req('POST', `${urls.identity}/auth/login`, { body: { username, password } });
  if (r.status !== 200) throw new Error(`login ${username}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.accessToken;
}

const tag = Date.now().toString(36);
const tokens: Record<string, string> = {};
const ids: { a: string; b: string } = { a: '', b: '' };

describe('authorisation (end to end)', () => {
  beforeAll(async () => {
    const rng = new Rng(7);
    // Two candidates with logins, plus one login per staff role.
    for (const who of ['a', 'b'] as const) {
      const app = await req('POST', `${urls.allocation}/applications`, { body: makeApplicant(rng, { feeWaiver: false }), headers: { 'idempotency-key': `authz-${tag}-${who}` } });
      ids[who] = app.body.id;
      await req('POST', `${urls.identity}/internal/users`, {
        headers: internal,
        body: { username: `authz-${tag}-${who}`, password: 'test-password', role: 'CANDIDATE', applicantId: app.body.id, displayName: `Candidate ${who}` },
      });
      tokens[who] = await login(`authz-${tag}-${who}`, 'test-password');
    }
    for (const role of ['CONTROLLER', 'FINANCE', 'SUBJECT_EXPERT', 'SCANNING_OPERATOR', 'HELPDESK', 'DEPARTMENT']) {
      await req('POST', `${urls.identity}/internal/users`, { headers: internal, body: { username: `authz-${tag}-${role}`, password: 'test-password', role, displayName: role } });
      tokens[role] = await login(`authz-${tag}-${role}`, 'test-password');
    }
    // Wait until payments has the fee records (ApplicationSubmitted is asynchronous).
    for (let i = 0; i < 50; i++) {
      const f = await req('GET', `${urls.payments}/fees/${ids.a}`, { headers: internal });
      if (f.status === 200) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  }, 60_000);

  const candidateRoutes = (id: string) => [
    ['GET', `${urls.allocation}/applications/${id}`],
    ['GET', `${urls.allocation}/applications/${id}/allocation`],
    ['GET', `${urls.allocation}/applications/${id}/admit-card`],
    ['GET', `${urls.payments}/fees/${id}`],
    ['POST', `${urls.payments}/fees/${id}/pay`],
    ['GET', `${urls.scoring}/candidates/${id}/marks-changes`],
  ];

  it("a candidate cannot read or act on another candidate's records in any service (ids swapped)", async () => {
    for (const [method, url] of candidateRoutes(ids.b)) {
      const r = await req(method, url, { token: tokens.a });
      expect(r.status, `${method} ${url}`).toBe(404); // indistinguishable from a record that does not exist
      expect(JSON.stringify(r.body)).not.toContain(ids.b);
    }
    // Uploading a photo for someone else is refused too.
    const photo = await fetch(`${urls.allocation}/applications/${ids.b}/photo`, { method: 'PUT', headers: { authorization: `Bearer ${tokens.a}`, 'content-type': 'image/png' }, body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
    expect(photo.status).toBe(404);
    // Their own records work.
    expect((await req('GET', `${urls.allocation}/applications/${ids.a}`, { token: tokens.a })).status).toBe(200);
    expect((await req('GET', `${urls.payments}/fees/${ids.a}`, { token: tokens.a })).status).toBe(200);
  });

  it('every protected route rejects a missing or invalid token with 401', async () => {
    const routes = [
      ...candidateRoutes(ids.a),
      ['GET', `${urls.allocation}/applications?rollNumber=R100000001`],
      ['POST', `${urls.allocation}/allocation/runs`],
      ['GET', `${urls.allocation}/allocation/runs`],
      ['GET', `${urls.allocation}/admit-cards/progress`],
      ['GET', `${urls.allocation}/invariants`],
      ['GET', `${urls.payments}/finance/overview`],
      ['GET', `${urls.payments}/invariants`],
      ['GET', `${urls.scoring}/scan/batches`],
      ['POST', `${urls.scoring}/scan/batches`],
      ['POST', `${urls.scoring}/keys`],
      ['GET', `${urls.scoring}/processes`],
      ['GET', `${urls.scoring}/normalisation/latest`],
      ['GET', `${urls.scoring}/review/sheets`],
      ['GET', `${urls.scoring}/invariants`],
      ['POST', `${urls.results}/publications`],
      ['GET', `${urls.results}/publications/current`],
      ['GET', `${urls.results}/invariants`],
      ['GET', `${urls.identity}/auth/me`],
      ['POST', `${urls.payments}/admin/clock`],
    ];
    for (const [method, url] of routes) {
      expect((await req(method, url)).status, `no token: ${method} ${url}`).toBe(401);
      expect((await req(method, url, { token: 'not.a.token' })).status, `bad token: ${method} ${url}`).toBe(401);
    }
    // Internal and dev endpoints need the internal token, not a user token.
    for (const [method, url] of [
      ['GET', `${urls.scoring}/internal/roster`],
      ['POST', `${urls.scoring}/dev/scoring/reset`],
      ['POST', `${urls.allocation}/dev/allocation/seed`],
      ['POST', `${urls.identity}/internal/users`],
    ]) {
      expect((await req(method, url, { token: tokens.CONTROLLER })).status, `${method} ${url}`).toBe(403);
    }
  });

  it('each role is limited to its own actions', async () => {
    const expectations: [string, string, string, number][] = [
      // role, method, url, expected status
      ['a', 'POST', `${urls.allocation}/allocation/runs`, 403],
      ['a', 'GET', `${urls.payments}/finance/overview`, 403],
      ['a', 'POST', `${urls.scoring}/keys`, 403],
      ['FINANCE', 'POST', `${urls.allocation}/allocation/runs`, 403],
      ['FINANCE', 'GET', `${urls.payments}/finance/overview`, 200],
      ['SUBJECT_EXPERT', 'POST', `${urls.results}/publications`, 403],
      ['SUBJECT_EXPERT', 'GET', `${urls.scoring}/processes`, 200],
      ['SCANNING_OPERATOR', 'GET', `${urls.scoring}/scan/batches`, 200],
      ['SCANNING_OPERATOR', 'POST', `${urls.scoring}/keys`, 403],
      ['HELPDESK', 'GET', `${urls.allocation}/applications/${ids.a}`, 200],
      ['HELPDESK', 'POST', `${urls.payments}/fees/${ids.a}/pay`, 403],
      ['HELPDESK', 'GET', `${urls.scoring}/scan/batches`, 403],
      ['DEPARTMENT', 'GET', `${urls.results}/publications/current`, 200],
      ['DEPARTMENT', 'GET', `${urls.allocation}/applications/${ids.a}`, 403],
      ['CONTROLLER', 'GET', `${urls.allocation}/allocation/runs`, 200],
      ['CONTROLLER', 'POST', `${urls.payments}/fees/${ids.a}/pay`, 403],
    ];
    for (const [who, method, url, expected] of expectations) {
      const r = await req(method, url, { token: tokens[who] });
      // 404 is acceptable where the role is allowed but the record does not exist (e.g. no publication yet).
      if (expected === 200) expect([200, 404], `${who} ${method} ${url}`).toContain(r.status);
      else expect(r.status, `${who} ${method} ${url}`).toBe(expected);
    }
  });

  it('the helpdesk sees a candidate\'s status, never their photo', async () => {
    const app = await req('GET', `${urls.allocation}/applications/${ids.a}`, { token: tokens.HELPDESK });
    expect(app.status).toBe(200);
    expect(app.body).not.toHaveProperty('photoKey');
    const own = await req('GET', `${urls.allocation}/applications/${ids.a}`, { token: tokens.a });
    expect(own.body).toHaveProperty('photoKey'); // the candidate sees their own
    const byRoll = await req('GET', `${urls.allocation}/applications?rollNumber=${own.body.rollNumber}`, { token: tokens.HELPDESK });
    expect(byRoll.body.id).toBe(ids.a);
    expect(byRoll.body).not.toHaveProperty('photoKey');
  });

  it('logins: wrong password and unknown user get the same answer; repeated failures are locked out', async () => {
    const wrong = await req('POST', `${urls.identity}/auth/login`, { body: { username: `authz-${tag}-a`, password: 'nope' } });
    const unknown = await req('POST', `${urls.identity}/auth/login`, { body: { username: `nobody-${tag}`, password: 'nope' } });
    expect(wrong).toEqual(unknown);
    expect(wrong.status).toBe(401);
    for (let i = 0; i < 9; i++) await req('POST', `${urls.identity}/auth/login`, { body: { username: `authz-${tag}-a`, password: 'nope' } });
    expect((await req('POST', `${urls.identity}/auth/login`, { body: { username: `authz-${tag}-a`, password: 'test-password' } })).status).toBe(429);
  });
});
