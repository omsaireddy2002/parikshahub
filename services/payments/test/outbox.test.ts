import { Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, createRedis, relayOnce, writeOutbox } from '@pariksha/shared';
import { createScratchTable, prisma, resetTables } from './helpers';

async function count(table: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}

describe('transactional outbox', () => {
  beforeAll(createScratchTable);
  beforeEach(resetTables);
  afterAll(() => prisma.$disconnect());

  it('commits the business row and the outbox row together', async () => {
    const e = createEvent({ type: 'test.happened', version: 1, producer: 'tests', payload: { id: 'a' } });

    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`INSERT INTO test_business_rows (id, note) VALUES ('a', 'created')`);
      await writeOutbox(tx, e);
    });

    expect(await count('test_business_rows')).toBe(1);
    const rows = await prisma.$queryRawUnsafe<{ event_id: string; envelope: { traceId: string } }[]>(
      `SELECT event_id::text, envelope FROM outbox`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe(e.eventId);
    expect(rows[0].envelope.traceId).toBe(e.traceId);
  });

  it('commits neither when the transaction fails after both writes', async () => {
    const e = createEvent({ type: 'test.happened', version: 1, producer: 'tests', payload: { id: 'b' } });

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`INSERT INTO test_business_rows (id, note) VALUES ('b', 'created')`);
        await writeOutbox(tx, e);
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');

    expect(await count('test_business_rows')).toBe(0);
    expect(await count('outbox')).toBe(0);
  });

  describe('relay', () => {
    const redis = createRedis();
    // A separate key prefix keeps these test queues away from the running workers.
    const queues = new Map<string, Queue>();
    const getQueue = (name: string) => {
      if (!queues.has(name)) queues.set(name, new Queue(name, { connection: redis, prefix: 'test-relay' }));
      return queues.get(name)!;
    };

    beforeEach(async () => {
      for (const q of [getQueue('allocation.events'), getQueue('scoring.events')]) await q.obliterate({ force: true });
    });
    afterAll(async () => {
      await Promise.all([...queues.values()].map((q) => q.close()));
      redis.disconnect();
    });

    it('publishes each event to every subscriber queue once and marks it published', async () => {
      const subscriptions = { 'test.happened': ['allocation', 'scoring'] as ('allocation' | 'scoring')[] };
      const events = [1, 2, 3].map((n) => createEvent({ type: 'test.happened', version: 1, producer: 'tests', payload: { n } }));
      await prisma.$transaction(async (tx) => {
        for (const e of events) await writeOutbox(tx, e);
      });

      expect(await relayOnce(prisma, getQueue, { subscriptions })).toBe(3);
      expect(await relayOnce(prisma, getQueue, { subscriptions })).toBe(0); // nothing left to publish

      for (const name of ['allocation.events', 'scoring.events']) {
        const jobs = await getQueue(name).getJobs(['waiting', 'prioritized']);
        expect(jobs.map((j) => j.id).sort()).toEqual(events.map((e) => e.eventId).sort());
      }
      const unpublished = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`,
      );
      expect(unpublished[0].n).toBe(0);
    });

    it('lets several relays run at once without publishing a row twice', async () => {
      const subscriptions = { 'test.happened': ['allocation'] as 'allocation'[] };
      await prisma.$transaction(async (tx) => {
        for (let n = 0; n < 50; n++) {
          await writeOutbox(tx, createEvent({ type: 'test.happened', version: 1, producer: 'tests', payload: { n } }));
        }
      });

      const handled = await Promise.all(
        Array.from({ length: 4 }, () => relayOnce(prisma, getQueue, { subscriptions, batchSize: 10 })),
      );
      // Drain whatever the concurrent batches left.
      let total = handled.reduce((a, b) => a + b, 0);
      for (let more = 1; more > 0; total += more) more = await relayOnce(prisma, getQueue, { subscriptions });

      expect(total).toBe(50); // every row handled by exactly one relay
      expect(await getQueue('allocation.events').count()).toBe(50);
    });
  });
});
