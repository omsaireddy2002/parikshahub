import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, createRedis, placeholderPhotoPng } from '@pariksha/shared';
import { loadAdmitCardConfig } from '../src/admit-cards/config';
import { generateCard, processChunk, type GenerateDeps } from '../src/admit-cards/generate';
import { changePhoto, onAllocationCompleted } from '../src/admit-cards/issue';
import { verifyUrl } from '../src/admit-cards/qr';
import { createCardQueues, type CardQueues } from '../src/admit-cards/queues';
import { readStatus, rebuildStatusCache, StatusCache, toRecord } from '../src/admit-cards/status-cache';
import { Storage } from '../src/admit-cards/storage';
import { verifyCard } from '../src/admit-cards/verify';
import { startCardConsumers } from '../src/admit-cards/workers';
import { generateAllocationData } from '../src/allocation/generator';
import { executeRun } from '../src/allocation/run';
import { newRun, prisma, resetAllocationTables } from './helpers';

/**
 * Admit cards against real Postgres (allocation test schema), real MinIO and
 * real Redis. Queues use test-only names, so the platform's own admit-card
 * workers never pick these jobs up.
 */

const SEED = 99_001; // a seed the scenarios do not use, so applicant ids never clash with live data
const NAMES = { bulk: 'test.admit-cards.bulk', urgent: 'test.admit-cards.urgent', maintenance: 'test.admit-cards.maintenance' };

const redis = createRedis();
const config = { ...loadAdmitCardConfig(), chunkSize: 20 };
const storage = new Storage(config);
const cache = new StatusCache(redis);
const deps: GenerateDeps = { db: prisma, storage, cache, config };
let queues: CardQueues;

/** Seed, allocate, and create the run's PENDING cards (what the allocation worker does on AllocationCompleted). */
async function issueCards(applicants: number) {
  await generateAllocationData(prisma, { seed: SEED, applicants, centres: 6, reset: true, redis });
  const runId = await newRun();
  await executeRun(prisma, runId);
  const event = createEvent({ type: 'AllocationCompleted', version: 1, producer: 'allocation', payload: { runId } });
  const after = await prisma.$transaction((tx) => onAllocationCompleted(event, tx, { queues, cache, config }), { timeout: 60_000 });
  return { runId, batchId: `run-${runId}`, after };
}

const issuedEvents = () => prisma.outboxEvent.count({ where: { type: 'AdmitCardIssued' } });
const current = () => prisma.admitCard.findMany({ where: { status: { in: ['PENDING', 'GENERATED'] } } });

describe('admit cards', () => {
  beforeAll(async () => {
    await storage.ensurePlaceholderPhotos();
    queues = createCardQueues(redis, NAMES);
  });
  beforeEach(async () => {
    await resetAllocationTables();
    await prisma.$executeRawUnsafe('TRUNCATE admit_cards, admit_card_batches, photo_changes');
    await Promise.all([queues.bulk.obliterate({ force: true }), queues.urgent.obliterate({ force: true })]);
  });
  afterAll(async () => {
    await Promise.all([queues.bulk.close(), queues.urgent.close()]);
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('creates one PENDING card per allocated candidate, chunked, and enqueues each chunk once', async () => {
    const { batchId, after } = await issueCards(50);
    const cards = await current();
    expect(cards).toHaveLength(50);
    expect(new Set(cards.map((c) => c.chunkNo))).toEqual(new Set([0, 1, 2]));
    await after();
    await after(); // enqueueing twice (e.g. a redelivered event) adds no jobs: deterministic job ids
    expect(await queues.bulk.count()).toBe(3);
    expect((await queues.bulk.getJobs(['prioritized', 'waiting'])).map((j) => j.id).sort()).toEqual([`${batchId}-0`, `${batchId}-1`, `${batchId}-2`]);
  });

  it('a chunk retried after a crash finishes the rest, with no duplicates', async () => {
    const { batchId } = await issueCards(20);
    await expect(
      processChunk(deps, batchId, 0, {
        parallel: 1,
        onCardGenerated: (n) => {
          if (n === 7) throw new Error('worker killed');
        },
      }),
    ).rejects.toThrow('worker killed');
    expect(await prisma.admitCard.count({ where: { status: 'GENERATED' } })).toBe(7);

    const retry = await processChunk(deps, batchId, 0);
    expect(retry).toMatchObject({ pending: 13, generated: 13, failed: 0 });
    const cards = await current();
    expect(cards.every((c) => c.status === 'GENERATED')).toBe(true);
    expect(new Set(cards.map((c) => c.applicantId)).size).toBe(20);
    expect(await issuedEvents()).toBe(20); // AdmitCardIssued once per card
    for (const c of cards) expect(await storage.cardExists(c.objectKey!)).toBe(true);
  });

  it('two workers running the same chunk at once still issue each card once', async () => {
    const { batchId } = await issueCards(20);
    const [a, b] = await Promise.all([processChunk(deps, batchId, 0), processChunk(deps, batchId, 0)]);
    expect(a.generated + b.generated).toBe(20);
    expect(await issuedEvents()).toBe(20);
    expect((await current()).filter((c) => c.status === 'GENERATED')).toHaveLength(20);
  });

  it('a photo change supersedes the card: the old QR says INVALID, the new one VALID', async () => {
    const { batchId } = await issueCards(20);
    await processChunk(deps, batchId, 0);
    const old = (await current())[0];
    const oldQr = new URL(verifyUrl(config.publicBaseUrl, config.qrSecret, old.id, old.version)).searchParams;
    const q = (p: URLSearchParams) => ({ card: p.get('card')!, v: p.get('v')!, sig: p.get('sig')! });
    expect((await verifyCard(prisma, config.qrSecret, q(oldQr))).result).toBe('VALID');

    const changed = await changePhoto(prisma, { storage, queues, cache }, old.applicantId, placeholderPhotoPng(4242));
    expect(changed?.newCard?.version).toBe(old.version + 1);
    const oldNow = await verifyCard(prisma, config.qrSecret, q(oldQr));
    expect(oldNow).toMatchObject({ result: 'INVALID', currentVersion: old.version + 1 });
    expect((oldNow as { reason: string }).reason).toMatch(/replaced/);

    expect(await generateCard(deps, changed!.newCard!.id)).toBe('generated');
    const newQr = new URL(verifyUrl(config.publicBaseUrl, config.qrSecret, changed!.newCard!.id, old.version + 1)).searchParams;
    expect((await verifyCard(prisma, config.qrSecret, q(newQr))).result).toBe('VALID');
    expect((await verifyCard(prisma, config.qrSecret, q(oldQr))).result).toBe('INVALID');
    // Only that one candidate's card changed.
    expect(await prisma.admitCard.count({ where: { status: 'SUPERSEDED' } })).toBe(1);
    expect(await prisma.photoChange.count()).toBe(1);
  });

  it('rejects a QR code whose signature was tampered with', async () => {
    const { batchId } = await issueCards(5);
    await processChunk(deps, batchId, 0);
    const card = (await current())[0];
    const p = new URL(verifyUrl(config.publicBaseUrl, config.qrSecret, card.id, card.version)).searchParams;
    const sig = p.get('sig')!;
    const tampered = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
    const r = await verifyCard(prisma, config.qrSecret, { card: card.id, v: String(card.version), sig: tampered });
    expect(r).toMatchObject({ result: 'INVALID' });
    expect((r as { reason: string }).reason).toMatch(/signature/);
    // Claiming a different version with the old signature fails too.
    expect((await verifyCard(prisma, config.qrSecret, { card: card.id, v: String(card.version + 1), sig })).result).toBe('INVALID');
  });

  it('an urgent card is generated while bulk chunks are still queued', async () => {
    const { batchId, after } = await issueCards(160); // 8 chunks of 20
    await after();
    const consumers = startCardConsumers(deps, redis, { concurrency: 1, cardParallelism: 1, names: NAMES });
    try {
      // Wait until the bulk run has started, then change the photo of a candidate whose card is done.
      let done = await prisma.admitCard.findFirst({ where: { batchId, status: 'GENERATED' } });
      for (let i = 0; !done && i < 200; i++) {
        await new Promise((r) => setTimeout(r, 50));
        done = await prisma.admitCard.findFirst({ where: { batchId, status: 'GENERATED' } });
      }
      expect(done).not.toBeNull();
      const changed = await changePhoto(prisma, { storage, queues, cache }, done!.applicantId, placeholderPhotoPng(777));
      const newId = changed!.newCard!.id;

      let urgent = await prisma.admitCard.findUniqueOrThrow({ where: { id: newId } });
      for (let i = 0; urgent.status !== 'GENERATED' && i < 200; i++) {
        await new Promise((r) => setTimeout(r, 50));
        urgent = await prisma.admitCard.findUniqueOrThrow({ where: { id: newId } });
      }
      expect(urgent.status).toBe('GENERATED');
      const bulkPending = await prisma.admitCard.count({ where: { batchId, status: 'PENDING' } });
      expect(bulkPending).toBeGreaterThan(0); // it did not wait for the bulk run
    } finally {
      await consumers.close();
    }
  }, 60_000);

  it('status reads come from Redis during generation and survive Redis being wiped', async () => {
    const { batchId } = await issueCards(20);
    const someone = (await current())[0].applicantId;
    await redis.del(`admitcard:${someone}`);

    const first = await readStatus(prisma, cache, someone);
    expect(first).toMatchObject({ source: 'db', rec: { status: 'PENDING' } });
    expect((await readStatus(prisma, cache, someone)).source).toBe('cache'); // read-through filled it

    await processChunk(deps, batchId, 0);
    expect((await readStatus(prisma, cache, someone)).rec?.status).toBe('GENERATED');

    // A late, older write cannot overwrite newer state (compare-and-set on version and status).
    const card = await prisma.admitCard.findFirstOrThrow({ where: { applicantId: someone } });
    await cache.write(toRecord({ ...card, status: 'PENDING' }));
    expect((await readStatus(prisma, cache, someone)).rec?.status).toBe('GENERATED');

    // Wipe the read model and rebuild it from admit_cards.
    const ids = (await current()).map((c) => `admitcard:${c.applicantId}`);
    await redis.del(...ids);
    expect(await rebuildStatusCache(prisma, cache)).toBe(20);
    expect((await readStatus(prisma, cache, someone)).source).toBe('cache');
  });

  const rerun = async () => {
    const runId = await newRun();
    await executeRun(prisma, runId);
    const ev = createEvent({ type: 'AllocationCompleted', version: 1, producer: 'allocation', payload: { runId } });
    await prisma.$transaction((tx) => onAllocationCompleted(ev, tx, { queues, cache, config }));
    return runId;
  };

  it('a re-run with the same seats reissues nothing', async () => {
    const { batchId } = await issueCards(20);
    await processChunk(deps, batchId, 0);
    await rerun();
    expect(await prisma.admitCardBatch.count()).toBe(1); // no new batch: nothing changed
    expect(await prisma.admitCard.count({ where: { status: { in: ['SUPERSEDED', 'WITHDRAWN'] } } })).toBe(0);
  });

  it('after a re-run, a candidate without a seat is withdrawn and only moved candidates are reissued', async () => {
    const { batchId } = await issueCards(40);
    await processChunk(deps, batchId, 0);
    await processChunk(deps, batchId, 1);
    const before = new Map((await current()).map((c) => [c.applicantId, `${c.centreId}/${c.shift}/${c.seatNumber}`]));

    // One candidate is no longer eligible, so seats after theirs may shift.
    const dropped = [...before.keys()].sort()[0];
    await prisma.application.update({ where: { id: dropped }, data: { status: 'SUBMITTED' } });
    const runId = await rerun();

    const seats = new Map((await prisma.seatAllocation.findMany({ where: { runId } })).map((s) => [s.applicantId, `${s.centreId}/${s.shift}/${s.seatNumber}`]));
    const moved = [...seats.keys()].filter((id) => seats.get(id) !== before.get(id));
    expect(moved.length).toBeGreaterThan(0); // the test is only meaningful if someone moved
    expect(await prisma.admitCard.findFirst({ where: { applicantId: dropped }, orderBy: { version: 'desc' } })).toMatchObject({ status: 'WITHDRAWN' });
    expect(await prisma.admitCard.count({ where: { status: 'SUPERSEDED' } })).toBe(moved.length);
    // Every current card now matches the new seats exactly; nobody unmoved got a new card.
    const now = await current();
    expect(now).toHaveLength(39);
    for (const c of now) expect(`${c.centreId}/${c.shift}/${c.seatNumber}`).toBe(seats.get(c.applicantId));
    expect(now.filter((c) => c.version > 1).map((c) => c.applicantId).sort()).toEqual(moved.sort());
    expect(await prisma.outboxEvent.count({ where: { type: 'AdmitCardWithdrawn' } })).toBe(1);
  });
});
