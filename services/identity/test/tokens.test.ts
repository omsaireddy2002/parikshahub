import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allow, ownApplicantOnly, signAccessToken, verifyAccessToken } from '@pariksha/shared';

/** The shared token and authorisation middleware, against a tiny Express app. */
describe('access tokens and route guards', () => {
  let base = '';
  let server: http.Server;
  const candidate = (applicantId: string) => signAccessToken({ userId: 'u1', role: 'CANDIDATE', username: 'c1', applicantId });

  beforeAll(async () => {
    const app = express();
    app.get('/things/:id', allow('CANDIDATE', 'HELPDESK'), ownApplicantOnly('id'), (req, res) => void res.json({ id: req.params.id }));
    app.get('/controller-only', allow('CONTROLLER'), (_req, res) => void res.json({ ok: true }));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  const get = (path: string, token?: string, internal?: string) =>
    fetch(`${base}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(internal ? { 'x-internal-token': internal } : {}) } });

  it('signs and verifies a token with role, subject and applicant id', () => {
    expect(verifyAccessToken(candidate('A'))).toMatchObject({ userId: 'u1', role: 'CANDIDATE', applicantId: 'A' });
  });

  it('rejects a missing, malformed, expired, forged or foreign token with 401', async () => {
    const secret = process.env.JWT_SECRET!;
    const expired = jwt.sign({ role: 'CANDIDATE', applicantId: 'A' }, secret, { subject: 'u1', expiresIn: -10, issuer: 'parikshahub-identity' });
    const forged = jwt.sign({ role: 'CONTROLLER' }, 'not-the-secret', { subject: 'u1', expiresIn: 60, issuer: 'parikshahub-identity' });
    const foreign = jwt.sign({ role: 'CONTROLLER' }, secret, { subject: 'u1', expiresIn: 60, issuer: 'someone-else' });
    const noneAlg = jwt.sign({ role: 'CONTROLLER' }, '', { subject: 'u1', algorithm: 'none', issuer: 'parikshahub-identity' });
    for (const token of [undefined, 'garbage', expired, forged, foreign, noneAlg]) {
      expect((await get('/things/A', token)).status, String(token).slice(0, 20)).toBe(401);
    }
  });

  it('a candidate reaches only their own id; another id looks like it does not exist', async () => {
    expect((await get('/things/A', candidate('A'))).status).toBe(200);
    expect((await get('/things/B', candidate('A'))).status).toBe(404);
  });

  it('staff roles are not restricted to one applicant; the wrong role gets 403', async () => {
    const helpdesk = signAccessToken({ userId: 'u2', role: 'HELPDESK', username: 'h' });
    expect((await get('/things/B', helpdesk)).status).toBe(200);
    expect((await get('/controller-only', helpdesk)).status).toBe(403);
    expect((await get('/controller-only', candidate('A'))).status).toBe(403);
  });

  it('the internal token acts as INTERNAL and passes every guard; a wrong internal token does not', async () => {
    expect((await get('/controller-only', undefined, process.env.INTERNAL_TOKEN)).status).toBe(200);
    expect((await get('/controller-only', undefined, 'wrong')).status).toBe(401);
  });
});
