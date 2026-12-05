import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { executeCancellation } from '../src/allocation/cancel';
import { checkAllocationInvariants } from '../src/allocation/invariants';
import { executeRun } from '../src/allocation/run';
import { newRun, prisma, resetAllocationTables } from './helpers';

/**
 * Invariants 2 and 3 under RANDOM sequences of actions (property-based, fast-check),
 * against the real database code: applications becoming eligible, full allocation
 * runs, re-runs, centre cancellations (whole centre or one shift) and photo updates,
 * in any order. After EVERY action:
 *   - no centre/shift over capacity, no seat shared, nobody at a cancelled centre,
 *   - every candidate in the active run's snapshot holds exactly one seat, needs met
 *     (the service's own invariant checks, which the scenario runner also uses),
 * and whenever the data has not changed since the last full run, a re-run gives
 * the identical result (same input and result hashes).
 *
 * Reproducible: the seed is fixed and printed. More runs:
 *   PROPERTY_RUNS=500 PROPERTY_SEED=123 docker compose run --rm tests npx vitest run allocation.property
 */
const SEED = Number(process.env.PROPERTY_SEED ?? 20261205);
const RUNS = Number(process.env.PROPERTY_RUNS ?? 12);

const DISTRICTS = ['D01', 'D02', 'D03', 'D04'];

type Action =
  | { kind: 'eligible'; count: number }
  | { kind: 'run' }
  | { kind: 'cancel'; centre: number; shift: number | null }
  | { kind: 'photo'; applicant: number };

const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('eligible' as const), count: fc.integer({ min: 1, max: 40 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('run' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('cancel' as const), centre: fc.integer({ min: 0, max: 5 }), shift: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('photo' as const), applicant: fc.nat() }) },
);

/** Small, tight data so capacity, ground floor and scribes really bind. */
const world = fc.record({
  centres: fc.array(fc.record({ seats: fc.integer({ min: 8, max: 30 }), gf: fc.integer({ min: 1, max: 6 }), scribes: fc.integer({ min: 0, max: 2 }) }), { minLength: 6, maxLength: 6 }),
  applicants: fc.array(
    fc.record({ prefs: fc.shuffledSubarray(DISTRICTS, { minLength: 3, maxLength: 3 }), minute: fc.integer({ min: 0, max: 10_000 }), access: fc.integer({ min: 0, max: 19 }) }),
    { minLength: 60, maxLength: 160 },
  ),
});

type World = typeof world extends fc.Arbitrary<infer T> ? T : never;

async function build(w: World) {
  await resetAllocationTables();
  await prisma.district.createMany({ data: DISTRICTS.map((code) => ({ code, name: code })) });
  const centres = w.centres.map((c, i) => ({ id: `C${i}`, district: DISTRICTS[i % DISTRICTS.length], ...c }));
  await prisma.centre.createMany({ data: centres.map((c) => ({ id: c.id, districtCode: c.district, name: `Centre ${c.id}` })) });
  await prisma.centreShift.createMany({
    data: centres.flatMap((c) =>
      [1, 2, 3].map((shift) => {
        const gf = Math.min(c.gf, c.seats);
        return { centreId: c.id, shift, seats: c.seats, groundFloorSeats: gf, scribeSlots: Math.min(c.scribes, gf) };
      }),
    ),
  });
  // About 1 in 10 needs a ground-floor seat, 1 in 20 a scribe (access 0 = scribe, 1 = ground floor).
  const ids: string[] = [];
  await prisma.application.createMany({
    data: w.applicants.map((a, i) => {
      const id = randomUUID();
      ids.push(id);
      return {
        id,
        name: `P${i}`,
        dateOfBirth: new Date('1999-01-01'),
        photoKey: 'placeholder/0.png',
        districtPrefs: a.prefs,
        needsScribe: a.access === 0,
        needsGroundFloor: a.access <= 1,
        appliedAt: new Date(Date.UTC(2026, 9, 1) + a.minute * 60_000),
        status: 'SUBMITTED' as const,
        source: 'GENERATED',
      };
    }),
  });
  return { ids };
}

const failed = async () => (await checkAllocationInvariants(prisma)).filter((c) => !c.passed);

describe('allocation invariants under random action sequences (property-based)', () => {
  afterAll(() => prisma.$disconnect());

  it(`invariants 2 and 3 hold after every action; a re-run on unchanged data is identical (seed ${SEED}, ${RUNS} runs)`, async () => {
    console.log(`allocation property test: seed=${SEED} runs=${RUNS} (set PROPERTY_SEED / PROPERTY_RUNS to change)`);
    await fc.assert(
      fc.asyncProperty(world, fc.array(action, { minLength: 3, maxLength: 9 }), async (w, actions) => {
        const { ids } = await build(w);
        let eligible = 0;
        let lastFull: { inputHash: string | null; resultHash: string | null } | null = null;
        let dataChanged = true; // since the last successful full run
        for (const a of actions) {
          if (a.kind === 'eligible') {
            const next = ids.slice(eligible, eligible + a.count);
            eligible += next.length;
            if (next.length > 0) {
              await prisma.application.updateMany({ where: { id: { in: next } }, data: { status: 'ELIGIBLE', feeStatus: 'PAID' } });
              dataChanged = true;
            }
          } else if (a.kind === 'run') {
            const runId = await newRun();
            const outcome = await executeRun(prisma, runId);
            const run = await prisma.allocationRun.findUniqueOrThrow({ where: { id: runId } });
            if (outcome === 'completed') {
              // Re-run on the same data: the identical result.
              if (!dataChanged && lastFull) expect([run.inputHash, run.resultHash]).toEqual([lastFull.inputHash, lastFull.resultHash]);
              lastFull = { inputHash: run.inputHash, resultHash: run.resultHash };
              dataChanged = false;
            } else {
              expect(run.active).toBe(false); // a failed run never becomes the allocation
            }
          } else if (a.kind === 'cancel') {
            const slots = await prisma.centreShift.findMany({ where: { centreId: `C${a.centre}`, ...(a.shift ? { shift: a.shift } : {}), cancelledAt: null } });
            const active = await prisma.allocationRun.findFirst({ where: { active: true } });
            if (slots.length > 0 && active) {
              const c = await prisma.centreCancellation.create({ data: { centreId: `C${a.centre}`, shift: a.shift, reason: 'random test', status: 'QUEUED', requestedAt: new Date() } });
              const outcome = await executeCancellation(prisma, c.id);
              if (outcome === 'completed') {
                const done = await prisma.centreCancellation.findUniqueOrThrow({ where: { id: c.id } });
                // Only the cancelled slots' candidates (and renumbered ones, same centre/shift) changed.
                const moves = await prisma.seatMove.findMany({ where: { runId: done.runId! } });
                const before = new Map((await prisma.seatAllocation.findMany({ where: { runId: active.id } })).map((s) => [s.applicantId, s]));
                const after = await prisma.seatAllocation.findMany({ where: { runId: done.runId! } });
                const movedIds = new Set(moves.map((m) => m.applicantId));
                for (const s of after) {
                  const b = before.get(s.applicantId)!;
                  if (!movedIds.has(s.applicantId)) expect([s.centreId, s.shift, s.seatNumber]).toEqual([b.centreId, b.shift, b.seatNumber]);
                }
                expect(after.length).toBe(before.size);
              }
              dataChanged = true; // capacity changed (or nothing, if it failed: harmless)
            }
          } else {
            // A photo is not an allocation input: it must never change anyone's seat.
            if (ids.length > 0) await prisma.application.update({ where: { id: ids[a.applicant % ids.length] }, data: { photoKey: `placeholder/${a.applicant % 7}.png` } });
          }
          expect(await failed()).toEqual([]);
        }
      }),
      { numRuns: RUNS, seed: SEED, verbose: 1, endOnFailure: true },
    );
  }, 300_000);
});
