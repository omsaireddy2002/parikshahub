import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent } from '@pariksha/shared';
import { ingestSheet } from '../src/ingest';
import { publishKey } from '../src/keys';
import { marksChanges } from '../src/marks';
import { checkRescoreComplete, onKeyRevised, rescoreChunk, runNormalisation, sweepProcesses } from '../src/process';
import { RESCORE_CHUNKS } from '../src/queues';
import { createBatch, uploadSheet } from '../src/scan';
import { keyFor, prisma, queues, resetScoring, seedRoster, sheetFor, storage } from './helpers';

/** Re-scoring and normalisation (Scenarios 10, 11): idempotent, crash-safe, counted. */
describe('re-scoring process', () => {
  beforeAll(() => storage.ensureBucket());
  beforeEach(resetScoring);
  afterAll(() => prisma.$disconnect());

  /** n candidates in shift 1, their sheets uploaded and ingested (no key yet, so unscored). */
  async function sheetsInShift1(n: number) {
    const { entries } = await seedRoster(n, [1]);
    const sheets = entries.map((e) => sheetFor(e));
    await createBatch(prisma, 'HUB-A', 'B1', sheets.map((s) => ({ sheetId: s.sheetId, contentHash: s.contentHash })));
    for (const s of sheets) {
      await uploadSheet(prisma, { storage, queues }, 'HUB-A', 'B1', s.sheetId, s.body);
      await ingestSheet(prisma, { storage, queues }, s.sheetId);
    }
    return { entries, sheets };
  }

  /** Publish a key and start its process the way the worker would (KeyRevised consumer). */
  async function publishAndStart(answers: unknown, reason = 'key') {
    const r = await publishKey(prisma, { shift: 1, status: 'PROVISIONAL', reason, answers });
    if (!r.ok) throw new Error(r.error);
    const event = createEvent({ type: 'KeyRevised', version: 1, producer: 'scoring', payload: { keyVersionId: r.key.id, shift: 1 } });
    await prisma.$transaction((tx) => onKeyRevised(event, tx, queues));
    return prisma.rescoreProcess.findUniqueOrThrow({ where: { keyVersionId: r.key.id } });
  }
  const allChunks = async (processId: string) => {
    for (let c = 0; c < RESCORE_CHUNKS; c++) await rescoreChunk(prisma, processId, c);
  };

  it('scores every sheet once, however many times the chunks run (also concurrently)', async () => {
    await sheetsInShift1(60);
    const p = await publishAndStart(keyFor(1));
    await Promise.all([allChunks(p.id), allChunks(p.id)]); // every chunk twice, at the same time
    await allChunks(p.id); // and once more
    expect(await prisma.score.count({ where: { keyVersionId: p.keyVersionId } })).toBe(60);
    expect(await checkRescoreComplete(prisma, p.id)).toBe(true);
    expect((await prisma.rescoreProcess.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('NORMALISING');
  });

  it('normalisation counts only candidates who appeared and were scored: review, corrupt and conflicting sheets are left out', async () => {
    // 30 good sheets in shift 1, plus one unreadable (REVIEW) and one corrupt (CORRUPT).
    const { entries, sheets } = await sheetsInShift1(30);
    // Two more sheets with new barcodes: neither can be scored.
    const unreadable = sheetFor({ applicantId: randomUUID(), shift: 1 }, { unreadableRate: 1 });
    const corrupt = sheetFor({ applicantId: randomUUID(), shift: 1 }, { corrupt: true });
    await createBatch(prisma, 'HUB-B', 'B2', [unreadable, corrupt].map((s) => ({ sheetId: s.sheetId, contentHash: s.contentHash })));
    for (const s of [unreadable, corrupt]) {
      await uploadSheet(prisma, { storage, queues }, 'HUB-B', 'B2', s.sheetId, s.body);
      await ingestSheet(prisma, { storage, queues }, s.sheetId).catch(() => undefined); // the corrupt one throws (DLQ)
    }
    // Another hub sends one of the 30 barcodes with different content: a conflict.
    const altered = sheetFor(entries[5], { altered: true });
    await createBatch(prisma, 'HUB-C', 'C1', [{ sheetId: altered.sheetId, contentHash: altered.contentHash }]);
    expect((await uploadSheet(prisma, { storage, queues }, 'HUB-C', 'C1', altered.sheetId, altered.body)).kind).toBe('conflict');
    expect(await prisma.sheet.groupBy({ by: ['status'], _count: true })).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 'REVIEW', _count: 1 }), expect.objectContaining({ status: 'CORRUPT', _count: 1 })]),
    );

    const p = await publishAndStart(keyFor(1));
    await allChunks(p.id);
    await checkRescoreComplete(prisma, p.id);
    expect(await runNormalisation(prisma, p.id, storage)).toBe('done');
    const v = await prisma.normalisationVersion.findFirstOrThrow({ orderBy: { version: 'desc' } });
    const included = new Set((await prisma.normalisedMark.findMany({ where: { normalisationVersionId: v.id } })).map((m) => m.applicantId));
    expect(included.size).toBe(29); // 30 scored, minus the one with an open conflict
    expect(included.has(entries[5].applicantId)).toBe(false);
    expect(sheets.length).toBe(30);
  });

  it('a crash in the middle of a chunk leaves nothing of that chunk; the retry completes it exactly', async () => {
    await sheetsInShift1(80);
    const p = await publishAndStart(keyFor(1));
    // Every chunk crashes after scoring its sheets but before committing.
    for (let c = 0; c < RESCORE_CHUNKS; c++) {
      await expect(
        rescoreChunk(prisma, p.id, c, { hooks: { beforeCommit: async () => { throw new Error('worker killed'); } } }),
      ).rejects.toThrow('worker killed');
    }
    expect(await prisma.score.count()).toBe(0); // every crashed chunk rolled back entirely
    expect(await checkRescoreComplete(prisma, p.id)).toBe(false); // counts say: not done

    await allChunks(p.id); // the retries
    expect(await prisma.score.count({ where: { keyVersionId: p.keyVersionId } })).toBe(80);
    expect(await checkRescoreComplete(prisma, p.id)).toBe(true);
  });

  it('a revised key re-scores, normalises once (even with two racing jobs), and explains every change', async () => {
    const { entries } = await sheetsInShift1(40);
    const p1 = await publishAndStart(keyFor(1), 'provisional');
    await allChunks(p1.id);
    await checkRescoreComplete(prisma, p1.id);
    expect(await runNormalisation(prisma, p1.id, storage)).toBe('done');

    const revised = keyFor(1).map((e) =>
      e.q === 10 ? { q: 10, accepted: [...e.accepted, e.accepted[0] === 'A' ? 'B' : 'A'].sort() } : e.q === 40 ? { q: 40, dropped: true } : e,
    );
    const p2 = await publishAndStart(revised, 'revised');
    await allChunks(p2.id);
    await checkRescoreComplete(prisma, p2.id);
    // Two normalisation jobs at once (two workers): exactly one new version.
    const outcomes = await Promise.all([runNormalisation(prisma, p2.id, storage), runNormalisation(prisma, p2.id, storage)]);
    expect(outcomes.sort()).toEqual(['done', 'skipped']);
    expect(await prisma.normalisationVersion.count()).toBe(2);
    expect((await prisma.rescoreProcess.findUniqueOrThrow({ where: { id: p2.id } })).status).toBe('DONE');

    // Old scores are kept as history; each sheet has one score per key.
    expect(await prisma.score.count()).toBe(80);
    const view = (await marksChanges(prisma, entries[0].applicantId))!;
    expect((view.questionsChanged as { question: number }[]).map((q) => q.question)).toEqual([10, 40]);
    const delta = (view.questionsChanged as { change: number }[]).reduce((a, q) => a + q.change, 0);
    expect(view.raw.change).toBe(delta);
    expect(view.keyVersions.old?.keyVersionId).toBe(p1.keyVersionId);
    expect(view.keyVersions.new.keyVersionId).toBe(p2.keyVersionId);
    expect(view.normalised.old?.version).toBe(1);
    expect(view.normalised.new?.version).toBe(2);
  });

  it('the sweeper leaves a process alone while its chunks are still queued, and sweeps stragglers after', async () => {
    await sheetsInShift1(20);
    const r = await publishKey(prisma, { shift: 1, status: 'PROVISIONAL', reason: 'key', answers: keyFor(1) });
    if (!r.ok) throw new Error(r.error);
    const event = createEvent({ type: 'KeyRevised', version: 1, producer: 'scoring', payload: { keyVersionId: r.key.id, shift: 1 } });
    const enqueueChunks = await prisma.$transaction((tx) => onKeyRevised(event, tx, queues));
    await enqueueChunks(); // 64 chunk jobs waiting in the (test) queue

    await sweepProcesses(prisma, queues);
    const sweeps = async () => (await queues.rescore.getJobs(['waiting', 'prioritized'])).filter((j) => j.data.sweep).length;
    expect(await sweeps()).toBe(0); // chunks are pending: no sweep (it would race them with one huge transaction)

    await queues.rescore.obliterate({ force: true }); // the chunks are gone (e.g. finished) but sheets remain unscored
    await sweepProcesses(prisma, queues);
    expect(await sweeps()).toBe(1);
  });

  it('a second key published while the first is still re-scoring supersedes it', async () => {
    await sheetsInShift1(10);
    const p1 = await publishAndStart(keyFor(1), 'first');
    const p2 = await publishAndStart(keyFor(1).map((e) => (e.q === 1 ? { q: 1, dropped: true } : e)), 'second');
    expect((await prisma.rescoreProcess.findUniqueOrThrow({ where: { id: p1.id } })).status).toBe('SUPERSEDED');
    await allChunks(p2.id);
    expect(await checkRescoreComplete(prisma, p2.id)).toBe(true);
  });
});
