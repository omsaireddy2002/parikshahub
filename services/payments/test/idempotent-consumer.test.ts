import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, handleEventOnce, type SqlClient } from '@pariksha/shared';
import { createScratchTable, prisma, resetTables } from './helpers';

const event = () => createEvent({ type: 'test.happened', version: 1, producer: 'tests', payload: { n: 1 } });

async function businessRowCount(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM test_business_rows`);
  return rows[0].n;
}

describe('idempotent consumer', () => {
  beforeAll(createScratchTable);
  beforeEach(resetTables);
  afterAll(() => prisma.$disconnect());

  it('handles the same event only once when it is delivered twice', async () => {
    const e = event();
    let calls = 0;
    const handler = async (tx: SqlClient) => {
      calls++;
      await tx.$executeRawUnsafe(`INSERT INTO test_business_rows (id, note) VALUES ($1, 'handled')`, e.eventId);
    };

    const first = await handleEventOnce(prisma, 'tests:consumer', e, handler);
    const second = await handleEventOnce(prisma, 'tests:consumer', e, handler); // duplicate / late delivery

    expect(first).toBe('processed');
    expect(second).toBe('duplicate');
    expect(calls).toBe(1);
    expect(await businessRowCount()).toBe(1);
  });

  it('handles the same event only once when two copies arrive at the same moment', async () => {
    const e = event();
    const handler = async (tx: SqlClient) => {
      await tx.$executeRawUnsafe(`INSERT INTO test_business_rows (id, note) VALUES (gen_random_uuid()::text, 'handled')`);
    };

    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => handleEventOnce(prisma, 'tests:consumer', e, handler)),
    );

    expect(outcomes.filter((o) => o === 'processed')).toHaveLength(1);
    expect(await businessRowCount()).toBe(1);
  });

  it('does not mark the event as processed if the handler fails, so a retry handles it', async () => {
    const e = event();
    const failing = async (tx: SqlClient) => {
      await tx.$executeRawUnsafe(`INSERT INTO test_business_rows (id, note) VALUES ($1, 'half done')`, e.eventId);
      throw new Error('crash in the middle of handling');
    };
    await expect(handleEventOnce(prisma, 'tests:consumer', e, failing)).rejects.toThrow('crash');
    expect(await businessRowCount()).toBe(0); // the half-done write was rolled back too

    const retry = await handleEventOnce(prisma, 'tests:consumer', e, async (tx) => {
      await tx.$executeRawUnsafe(`INSERT INTO test_business_rows (id, note) VALUES ($1, 'done')`, e.eventId);
    });
    expect(retry).toBe('processed');
    expect(await businessRowCount()).toBe(1);
  });

  it('tracks each consumer separately: two consumers of one event both handle it', async () => {
    const e = event();
    const noop = async () => {};
    expect(await handleEventOnce(prisma, 'allocation:test.happened', e, noop)).toBe('processed');
    expect(await handleEventOnce(prisma, 'scoring:test.happened', e, noop)).toBe('processed');
  });
});
