import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createQueue, createRedis } from '@pariksha/shared';
import { PrismaClient } from '../generated/prisma';
import { createResultsApp } from '../src/app';
import type { BuildJob } from '../src/publish';
import { LIMITS } from '../src/rate-limit';
import { clearPointerCache, syncReadModel, wipeReadModel } from '../src/read-model';
import { ResultsStorage } from '../src/storage';

/**
 * Rate limits on result lookups, through the real HTTP app. Two app instances
 * share one Redis (database 1), like two results containers: the limits hold
 * across both.
 */
const prisma = new PrismaClient({ datasourceUrl: process.env.RESULTS_TEST_DATABASE_URL });
const redis = createRedis(`${process.env.REDIS_URL ?? 'redis://localhost:6379'}/1`);
const buildQueue = createQueue<BuildJob>('test.results.build', redis);
const servers: http.Server[] = [];
let a = '';
let b = '';

async function start(): Promise<string> {
  const app = createResultsApp({ db: prisma, redis, storage: new ResultsStorage(), scoring: { readiness: async () => null }, buildQueue });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const lookup = (base: string, rollNumber: string, dateOfBirth: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/results/lookup`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ rollNumber, dateOfBirth }) });

describe('result lookup rate limits', () => {
  beforeAll(async () => {
    a = await start();
    b = await start();
  });
  beforeEach(async () => {
    const keys = await redis.keys('rl:results:*');
    if (keys.length) await redis.del(...keys);
    LIMITS.perIpPerMinute = 1000;
    LIMITS.failuresPerRoll = 10;
  });
  afterAll(async () => {
    for (const s of servers) await new Promise((r) => s.close(r));
    await buildQueue.close();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('after 10 wrong dates of birth for one roll number, the 11th lookup is refused with 429, on any instance', async () => {
    // One published row, visible now.
    await prisma.$executeRawUnsafe('TRUNCATE result_rows, result_revisions, publications');
    const pub = await prisma.publication.create({ data: { announcedAt: new Date(Date.now() - 60_000), createdAt: new Date() } });
    const rev = await prisma.resultRevision.create({
      data: { publicationId: pub.id, revisionNo: 1, normalisationVersionId: pub.id, reason: 'initial publication', liveFrom: new Date(Date.now() - 60_000), status: 'BUILT', readiness: { ready: true }, rowCount: 1, createdAt: new Date() },
    });
    await prisma.resultRow.create({
      data: { revisionId: rev.id, applicantId: pub.id, rollNumber: 'R100000002', name: 'Demo', dateOfBirth: new Date('2000-12-31'), shift: 1, rawQuarters: 400, normalisedHundredths: 10000, wrong: 0, rank: 1 },
    });
    await syncReadModel(prisma, redis);
    clearPointerCache();

    expect((await lookup(a, 'R100000002', '2000-12-31')).status).toBe(200); // correct details work
    const statuses: number[] = [];
    for (let i = 1; i <= 10; i++) statuses.push((await lookup(i % 2 ? a : b, 'R100000002', `1990-01-${String(i).padStart(2, '0')}`)).status);
    expect(statuses).toEqual(Array(10).fill(404));
    const blocked = await lookup(b, 'R100000002', '1990-02-01');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    // Even the correct date of birth is refused while the roll number is locked...
    expect((await lookup(a, 'R100000002', '2000-12-31')).status).toBe(429);
    // ...and other roll numbers are unaffected.
    expect((await lookup(a, 'R100000003', '1990-01-01')).status).toBe(404);
    await wipeReadModel(redis);
  });

  it('caps lookups per IP per minute across instances', async () => {
    LIMITS.perIpPerMinute = 5;
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await lookup(i % 2 ? a : b, `R10000001${i}`, '1990-01-01')).status);
    expect(statuses.slice(0, 5).every((s) => s !== 429)).toBe(true);
    expect(statuses.slice(5)).toEqual([429, 429]);
  });

  it('trusted internal tooling (internal token) is exempt', async () => {
    LIMITS.perIpPerMinute = 1;
    await lookup(a, 'R100000020', '1990-01-01');
    expect((await lookup(a, 'R100000021', '1990-01-01')).status).toBe(429);
    const token = process.env.INTERNAL_TOKEN ?? '';
    expect((await lookup(a, 'R100000022', '1990-01-01', { 'x-internal-token': token })).status).not.toBe(429);
  });
});
