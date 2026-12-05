import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, createQueue, createRedis, handleEventOnce, setLocalClockOffset } from '@pariksha/shared';
import { PrismaClient } from '../generated/prisma';
import { onCandidatesRegistered } from '../src/inputs';
import { checkResultsInvariants } from '../src/invariants';
import { candidateChanges, lookupFromDb, lookupFromRedis } from '../src/lookup';
import { buildRevision, createRevision, PublishRefused, recordDueRevisions, restoreRevisionRows, schedulePublication, type BuildJob } from '../src/publish';
import { clearPointerCache, POINTER_KEY, syncReadModel, wipeReadModel } from '../src/read-model';
import type { Readiness, ScoringClient } from '../src/scoring-client';
import { ResultsStorage } from '../src/storage';

/**
 * Publication and lookups against real Postgres (results test schema), real
 * MinIO and real Redis. Redis database 1, so the platform's live read model
 * (database 0) is never touched. Scoring is a fake: these tests also prove
 * that serving results never calls it.
 */
const prisma = new PrismaClient({ datasourceUrl: process.env.RESULTS_TEST_DATABASE_URL });
const redis = createRedis(`${process.env.REDIS_URL ?? 'redis://localhost:6379'}/1`);
const storage = new ResultsStorage();
const buildQueue = createQueue<BuildJob>('test.results.build', redis);

let readiness: (nv: string) => Readiness | null;
const scoring: ScoringClient = { readiness: async (nv) => readiness(nv) };
const ready = (nv: string): Readiness => ({ normalisationVersionId: nv, version: 1, keyVersionIds: {}, ready: true, blockers: [] });
const deps = { scoring, buildQueue };

const MIN = 60_000;
const minuteFromNow = (n: number) => new Date(Math.ceil((Date.now() + n * MIN) / MIN) * MIN).toISOString();

/** Candidates (as CandidatesRegistered would deliver them) and an imported normalisation version. */
async function seed(n: number, marks: (i: number) => number = (i) => 5000 + ((i * 37) % 2000)) {
  const candidates = Array.from({ length: n }, (_, i) => ({
    applicantId: randomUUID(),
    rollNumber: `R${String(100000001 + i)}`,
    name: `Candidate ${i}`,
    dateOfBirth: `199${i % 10}-0${(i % 9) + 1}-1${i % 10}`,
  }));
  const ev = createEvent({ type: 'CandidatesRegistered', version: 1, producer: 'allocation', payload: { candidates } });
  await handleEventOnce(prisma, 'results:CandidatesRegistered', ev, (tx) => onCandidatesRegistered(ev, tx));
  return { candidates, nv: await snapshot(candidates.map((c, i) => ({ applicantId: c.applicantId, h: marks(i), wrong: i % 5 }))) };
}

async function snapshot(marks: { applicantId: string; h: number; wrong: number }[]) {
  const nv = randomUUID();
  await prisma.normalisationSnapshot.create({
    data: { normalisationVersionId: nv, version: 1, keyVersionIds: {}, bucket: 'x', objectKey: 'x', sha256: 'x', candidates: marks.length, status: 'IMPORTED', receivedAt: new Date() },
  });
  await prisma.snapshotMark.createMany({
    data: marks.map((m) => ({ normalisationVersionId: nv, applicantId: m.applicantId, shift: 1, rawQuarters: m.h, normalisedHundredths: m.h, wrong: m.wrong, sheetId: `SH-${m.applicantId}` })),
  });
  return nv;
}

async function scheduleAndBuild(nv: string, announcedAt: string) {
  const rev = await schedulePublication(prisma, deps, { normalisationVersionId: nv, announcedAt });
  expect(await buildRevision(prisma, redis, storage, rev.id)).toBe('built');
  clearPointerCache();
  return rev;
}

describe('result publication', () => {
  beforeAll(() => storage.ensureBucket());
  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE result_rows, result_revisions, publications, snapshot_marks, normalisation_snapshots, candidates, outbox, processed_events');
    await wipeReadModel(redis);
    await buildQueue.obliterate({ force: true });
    setLocalClockOffset(0);
    readiness = ready;
  });
  afterAll(async () => {
    setLocalClockOffset(0);
    await buildQueue.close();
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('refuses to schedule while a key is provisional or review sheets remain, and creates nothing', async () => {
    const { nv } = await seed(5);
    readiness = (v) => ({ ...ready(v), ready: false, blockers: ['shift 2: key version 1 is PROVISIONAL, not FINAL', '3 sheet(s) waiting for human review'] });
    const err = await schedulePublication(prisma, deps, { normalisationVersionId: nv, announcedAt: minuteFromNow(5) }).catch((e) => e);
    expect(err).toBeInstanceOf(PublishRefused);
    expect(err.status).toBe(409);
    expect(err.detail.blockers).toHaveLength(2);
    expect(await prisma.publication.count()).toBe(0);
  });

  it('refuses a version whose marks are not imported, a time that is not a whole future minute, or scoring being unreachable', async () => {
    const { nv } = await seed(5);
    await expect(schedulePublication(prisma, deps, { normalisationVersionId: randomUUID(), announcedAt: minuteFromNow(5) })).rejects.toThrow(/not received/);
    await expect(schedulePublication(prisma, deps, { normalisationVersionId: nv, announcedAt: '2026-12-31T10:00:30.000Z' })).rejects.toThrow(/exact minute/);
    await expect(schedulePublication(prisma, deps, { normalisationVersionId: nv, announcedAt: '2020-01-01T10:00:00.000Z' })).rejects.toThrow(/future/);
    readiness = () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(schedulePublication(prisma, deps, { normalisationVersionId: nv, announcedAt: minuteFromNow(5) })).rejects.toThrow(/scoring is unavailable/);
  });

  it('nothing is visible before the announced minute; at the minute everyone sees it at once', async () => {
    const { candidates, nv } = await seed(50);
    const announcedAt = minuteFromNow(10);
    await scheduleAndBuild(nv, announcedAt);
    const all = () => Promise.all(candidates.map((c) => lookupFromRedis(redis, c.rollNumber, c.dateOfBirth)));

    setLocalClockOffset(Date.parse(announcedAt) - Date.now() - 1000); // one second before (the clock keeps moving)
    expect((await all()).every((r) => r.kind === 'not_published')).toBe(true);
    expect((await lookupFromDb(prisma, candidates[0].rollNumber, candidates[0].dateOfBirth)).kind).toBe('not_published');

    setLocalClockOffset(Date.parse(announcedAt) - Date.now()); // the minute itself
    const at = await all();
    expect(at.every((r) => r.kind === 'found')).toBe(true);
    // The switch is ONE key, written ahead of time; nothing else changed at the minute.
    const pointer = JSON.parse((await redis.get(POINTER_KEY))!);
    expect(pointer.current.liveFrom).toBe(announcedAt);
    // Database fallback gives the same answer.
    const fromDb = await lookupFromDb(prisma, candidates[0].rollNumber, candidates[0].dateOfBirth);
    expect(fromDb.kind === 'found' && fromDb.body.rank).toBe(at[0].kind === 'found' && at[0].body.rank);
    // The worker then records it LIVE.
    expect(await recordDueRevisions(prisma)).toBe(1);
    expect((await prisma.resultRevision.findFirstOrThrow()).status).toBe('LIVE');
  });

  it('a wrong date of birth and an unknown roll number get the same answer', async () => {
    const { candidates, nv } = await seed(5);
    const announcedAt = minuteFromNow(2);
    await scheduleAndBuild(nv, announcedAt);
    setLocalClockOffset(Date.parse(announcedAt) - Date.now() + 1000);
    expect(await lookupFromRedis(redis, candidates[0].rollNumber, '1900-01-01')).toEqual({ kind: 'not_found' });
    expect(await lookupFromRedis(redis, 'R999999999', candidates[0].dateOfBirth)).toEqual({ kind: 'not_found' });
    expect(await lookupFromDb(prisma, candidates[0].rollNumber, '1900-01-01')).toEqual({ kind: 'not_found' });
  });

  it('a revision never changes the previous one; changed candidates can see what changed', async () => {
    const { candidates, nv } = await seed(30);
    const announcedAt = minuteFromNow(2);
    const rev1 = await scheduleAndBuild(nv, announcedAt);
    setLocalClockOffset(Date.parse(announcedAt) - Date.now() + 1000);
    await recordDueRevisions(prisma);
    const before = await prisma.resultRow.findMany({ where: { revisionId: rev1.id }, orderBy: { rank: 'asc' } });

    // Corrected marks: candidate 0 gains 5 marks.
    const nv2 = await snapshot(candidates.map((c, i) => ({ applicantId: c.applicantId, h: (i === 0 ? 500 : 0) + 5000 + ((i * 37) % 2000), wrong: i % 5 })));
    const rev2 = await createRevision(prisma, deps, { normalisationVersionId: nv2, reason: 'shift 1 normalisation corrected' });
    expect(rev2.revisionNo).toBe(2);
    expect(await buildRevision(prisma, redis, storage, rev2.id)).toBe('built');
    clearPointerCache();

    // Revision 1 is untouched, and the database refuses to change it.
    expect(await prisma.resultRow.findMany({ where: { revisionId: rev1.id }, orderBy: { rank: 'asc' } })).toEqual(before);
    await expect(prisma.resultRow.updateMany({ where: { revisionId: rev1.id }, data: { rank: 1 } })).rejects.toThrow(/immutable/);
    await expect(prisma.resultRow.deleteMany({ where: { revisionId: rev1.id } })).rejects.toThrow(/immutable/);

    const r = await lookupFromRedis(redis, candidates[0].rollNumber, candidates[0].dateOfBirth);
    expect(r.kind === 'found' && r.body).toMatchObject({ revisionNo: 2, changedInThisRevision: true, changes: { previousRevisionNo: 1 } });
    const ch = await candidateChanges(prisma, candidates[0].rollNumber, candidates[0].dateOfBirth);
    expect(ch!.revisions.map((x) => [x.revisionNo, x.reason])).toEqual([[1, 'initial publication'], [2, 'shift 1 normalisation corrected']]);
    expect(ch!.revisions[1].result!.normalisedMarks - ch!.revisions[0].result!.normalisedMarks).toBe(5);

    await expect(createRevision(prisma, deps, { normalisationVersionId: nv2, reason: '' })).rejects.toThrow(/reason/);
    expect((await checkResultsInvariants(prisma, redis)).filter((c) => !c.passed)).toEqual([]);
  });

  it('a wiped read model is rebuilt from the database, and wiped rows from the archive', async () => {
    const { candidates, nv } = await seed(20);
    const announcedAt = minuteFromNow(2);
    const rev = await scheduleAndBuild(nv, announcedAt);
    setLocalClockOffset(Date.parse(announcedAt) - Date.now() + 1000);

    await wipeReadModel(redis);
    expect((await lookupFromRedis(redis, candidates[0].rollNumber, candidates[0].dateOfBirth)).kind).toBe('not_published'); // nothing in Redis
    await syncReadModel(prisma, redis);
    clearPointerCache();
    expect((await lookupFromRedis(redis, candidates[0].rollNumber, candidates[0].dateOfBirth)).kind).toBe('found');

    await prisma.$executeRawUnsafe('TRUNCATE result_rows'); // "the merit list is deleted"
    expect((await checkResultsInvariants(prisma, redis)).some((c) => !c.passed)).toBe(true);
    expect(await restoreRevisionRows(prisma, storage, rev.id)).toEqual({ rows: 20, inserted: 20 });
    expect((await checkResultsInvariants(prisma, redis)).filter((c) => !c.passed)).toEqual([]);
  });
});
