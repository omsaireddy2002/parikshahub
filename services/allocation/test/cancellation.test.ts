import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, createRedis, type CandidatesMovedV1 } from '@pariksha/shared';
import { loadAdmitCardConfig } from '../src/admit-cards/config';
import { onAllocationCompleted } from '../src/admit-cards/issue';
import { verifyUrl } from '../src/admit-cards/qr';
import { createCardQueues, type CardQueues } from '../src/admit-cards/queues';
import { StatusCache } from '../src/admit-cards/status-cache';
import { verifyCard } from '../src/admit-cards/verify';
import { executeCancellation, rederive } from '../src/allocation/cancel';
import { generateAllocationData } from '../src/allocation/generator';
import { checkAllocationInvariants } from '../src/allocation/invariants';
import { executeRun } from '../src/allocation/run';
import { newRun, prisma, resetAllocationTables } from './helpers';

/**
 * Scenario 3 against Postgres: a centre is cancelled; only its candidates
 * move (plus any renumbered to free a ground-floor seat), the derived run is
 * valid and re-derivable, old cards end with the reason, new cards go urgent.
 */
const NAMES = { bulk: 'test.cancel.bulk', urgent: 'test.cancel.urgent', maintenance: 'test.cancel.maintenance' };
const redis = createRedis();
const config = { ...loadAdmitCardConfig(), chunkSize: 500 };
const cache = new StatusCache(redis);
let queues: CardQueues;

async function issueCards(runId: string) {
  const event = createEvent({ type: 'AllocationCompleted', version: 1, producer: 'allocation', payload: { runId } });
  const after = await prisma.$transaction((tx) => onAllocationCompleted(event, tx, { queues, cache, config }), { timeout: 60_000 });
  await after();
}

/** Seed, allocate, issue cards, and mark them GENERATED (as if rendered). */
async function allocated(applicants: number, centres: number) {
  await generateAllocationData(prisma, { seed: 4242, applicants, centres, reset: true, redis });
  const runId = await newRun();
  expect(await executeRun(prisma, runId)).toBe('completed');
  await issueCards(runId);
  await prisma.admitCard.updateMany({ where: { status: 'PENDING' }, data: { status: 'GENERATED', generatedAt: new Date(), objectKey: 'x' } });
  return runId;
}

async function busiestCentre(runId: string) {
  const [top] = await prisma.$queryRaw<{ centre_id: string; n: number }[]>`
    SELECT centre_id, count(*)::int AS n FROM seat_allocations WHERE run_id = ${runId}::uuid GROUP BY centre_id ORDER BY n DESC, centre_id LIMIT 1`;
  return top;
}

const cancel = (centreId: string, shift: number | null = null) =>
  prisma.centreCancellation.create({ data: { centreId, shift, reason: 'building unsafe after flooding', status: 'QUEUED', requestedAt: new Date() } });

describe('centre cancellation (Scenario 3)', () => {
  beforeAll(() => {
    queues = createCardQueues(redis, NAMES);
  });
  beforeEach(async () => {
    await resetAllocationTables();
    await Promise.all([queues.bulk.obliterate({ force: true }), queues.urgent.obliterate({ force: true })]);
  });
  afterAll(async () => {
    await Promise.all([queues.bulk.close(), queues.urgent.close()]);
    redis.disconnect();
    await prisma.$disconnect();
  });

  it('moves only that centre\'s candidates into free seats, as a new run derived from the old one', async () => {
    const prevRun = await allocated(4000, 8);
    const top = await busiestCentre(prevRun);
    const before = new Map((await prisma.seatAllocation.findMany({ where: { runId: prevRun } })).map((s) => [s.applicantId, s]));
    const c = await cancel(top.centre_id);
    expect(await executeCancellation(prisma, c.id)).toBe('completed');

    const done = await prisma.centreCancellation.findUniqueOrThrow({ where: { id: c.id } });
    const run = await prisma.allocationRun.findUniqueOrThrow({ where: { id: done.runId! } });
    expect(run).toMatchObject({ kind: 'CANCELLATION', derivedFromRunId: prevRun, active: true, status: 'COMPLETED' });
    expect((await prisma.allocationRun.findUniqueOrThrow({ where: { id: prevRun } })).active).toBe(false); // kept as history
    expect(await prisma.seatAllocation.count({ where: { runId: prevRun } })).toBe(before.size);

    const moves = await prisma.seatMove.findMany({ where: { runId: run.id } });
    const cancelledMoves = moves.filter((m) => m.kind === 'CENTRE_CANCELLED');
    expect(cancelledMoves).toHaveLength(top.n);
    for (const m of moves.filter((x) => x.kind === 'SEAT_RENUMBERED')) {
      expect(m.toCentreId).toBe(m.fromCentreId); // a renumbered candidate keeps centre and shift
      expect(m.toShift).toBe(m.fromShift);
    }
    const moved = new Set(moves.map((m) => m.applicantId));
    const after = await prisma.seatAllocation.findMany({ where: { runId: run.id } });
    expect(after).toHaveLength(before.size);
    for (const s of after) {
      const b = before.get(s.applicantId)!;
      if (moved.has(s.applicantId)) expect(s.centreId === b.centreId && s.seatNumber === b.seatNumber && s.shift === b.shift).toBe(false);
      else expect([s.centreId, s.shift, s.seatNumber]).toEqual([b.centreId, b.shift, b.seatNumber]);
      expect(s.centreId).not.toBe(top.centre_id);
    }
    expect((await checkAllocationInvariants(prisma)).filter((x) => !x.passed)).toEqual([]);

    // Events in the same transaction: the run, its roster, and who moved.
    const outbox = await prisma.outboxEvent.findMany({ where: { type: { in: ['AllocationCompleted', 'CandidatesMoved'] } } });
    const movedEvents = outbox.filter((e) => e.type === 'CandidatesMoved').map((e) => (e.envelope as { payload: CandidatesMovedV1 }).payload);
    expect(movedEvents.flatMap((p) => p.moves.map((m) => m.applicantId)).sort()).toEqual([...moved].sort());
    expect(movedEvents.every((p) => p.moves.every((m) => /^R\d{9}$/.test(m.rollNumber)))).toBe(true);

    // Re-deriving from the same previous run and the same cancellation gives the identical result.
    const again = await rederive(prisma, c.id);
    expect(again!.identical).toBe(true);
  });

  it('reissues only the moved candidates\' cards, urgently; the old QR says INVALID with the reason', async () => {
    const prevRun = await allocated(3000, 6);
    const top = await busiestCentre(prevRun);
    const oldCards = await prisma.admitCard.findMany({ where: { centreId: top.centre_id, status: 'GENERATED' } });
    const untouched = await prisma.admitCard.count({ where: { status: 'GENERATED', centreId: { not: top.centre_id } } });
    const bulkBefore = await queues.bulk.count();
    const c = await cancel(top.centre_id);
    await executeCancellation(prisma, c.id);
    const done = await prisma.centreCancellation.findUniqueOrThrow({ where: { id: c.id } });
    await issueCards(done.runId!);
    await issueCards(done.runId!); // a redelivered event changes nothing

    const moved = await prisma.seatMove.count({ where: { runId: done.runId! } });
    const fresh = await prisma.admitCard.findMany({ where: { status: 'PENDING' } });
    expect(fresh).toHaveLength(moved);
    expect(fresh.every((k) => k.batchId === null && k.centreId !== top.centre_id)).toBe(true); // urgent, at the new centre
    expect(await queues.urgent.getJobCountByTypes('waiting', 'prioritized', 'delayed')).toBe(moved);
    expect(await queues.bulk.count()).toBe(bulkBefore); // nothing added to the bulk queue
    const stillValid = await prisma.admitCard.count({ where: { status: 'GENERATED' } });
    expect(stillValid).toBeGreaterThanOrEqual(untouched - moved); // everyone else keeps their card

    const old = oldCards[0];
    const url = new URL(verifyUrl('http://x', config.qrSecret, old.id, old.version));
    const r = await verifyCard(prisma, config.qrSecret, Object.fromEntries(url.searchParams));
    expect(r.result).toBe('INVALID');
    expect((r as { reason: string }).reason).toContain(`centre ${top.centre_id} cancelled`);
  });

  it('a later full run never seats anyone at the cancelled centre; cancelling it again is refused', async () => {
    const prevRun = await allocated(2000, 6);
    const top = await busiestCentre(prevRun);
    const c = await cancel(top.centre_id);
    await executeCancellation(prisma, c.id);
    const second = await cancel(top.centre_id);
    expect(await executeCancellation(prisma, second.id)).toBe('failed');
    expect((await prisma.centreCancellation.findUniqueOrThrow({ where: { id: second.id } })).summary).toMatchObject({ error: 'already cancelled' });

    const full = await newRun();
    expect(await executeRun(prisma, full)).toBe('completed');
    expect(await prisma.seatAllocation.count({ where: { runId: full, centreId: top.centre_id } })).toBe(0);
    expect((await checkAllocationInvariants(prisma)).filter((x) => !x.passed)).toEqual([]);
  });

  it('a cancellation that cannot place everyone changes nothing', async () => {
    const prevRun = await allocated(2000, 6);
    // Make every other centre full on paper: nobody can move.
    await prisma.$executeRaw`
      UPDATE centre_shifts cs
         SET seats = u.used, ground_floor_seats = LEAST(cs.ground_floor_seats, u.used), scribe_slots = LEAST(cs.scribe_slots, cs.ground_floor_seats, u.used)
        FROM (SELECT centre_id, shift, max(seat_number) AS used FROM seat_allocations WHERE run_id = ${prevRun}::uuid GROUP BY centre_id, shift) u
       WHERE u.centre_id = cs.centre_id AND u.shift = cs.shift`;
    expect(await prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM centre_shifts cs WHERE NOT EXISTS (SELECT 1 FROM seat_allocations s WHERE s.run_id = ${prevRun}::uuid AND s.centre_id = cs.centre_id AND s.shift = cs.shift)`).toEqual([]);
    const top = await busiestCentre(prevRun);
    const c = await cancel(top.centre_id);
    expect(await executeCancellation(prisma, c.id)).toBe('failed');
    expect((await prisma.allocationRun.findFirstOrThrow({ where: { active: true } })).id).toBe(prevRun);
    expect(await prisma.centreShift.count({ where: { cancelledAt: { not: null } } })).toBe(0);
  });
});
