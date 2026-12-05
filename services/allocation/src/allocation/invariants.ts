import type { Db } from '../db';

export interface InvariantCheck {
  name: string;
  passed: boolean;
  violations: unknown[];
}

/**
 * Invariants 2 and 3 for the ACTIVE allocation run, from this service's own
 * records (GET /internal/invariants). Determinism (same data -> same result)
 * is checked by the scenario runner, which runs allocation twice.
 *
 * "Every eligible candidate holds exactly one seat" is checked against the
 * run's own snapshot: the run recorded how many eligible candidates it read
 * (eligibleCount), so its seat rows must number exactly that, each for a
 * different candidate who is still eligible. Timestamps are deliberately not
 * used to decide who was in the snapshot: they come from a clock that tests
 * move, and from another service.
 *
 * Candidates who are eligible but not in the active run (they became
 * eligible after it) are reported as information: they need the next run.
 */
export async function checkAllocationInvariants(db: Db): Promise<InvariantCheck[]> {
  const active = await db.allocationRun.findFirst({ where: { active: true } });
  const eligible = await db.application.count({ where: { status: 'ELIGIBLE' } });
  const check = (name: string, violations: unknown[]): InvariantCheck => ({ name, passed: violations.length === 0, violations });

  if (!active) {
    // Before the first allocation run nobody is expected to hold a seat yet.
    return [{ name: `info: no active allocation run yet (${eligible} eligible candidate(s) waiting)`, passed: true, violations: [] }];
  }
  const runId = active.id;

  // The checks are independent full passes over the run, so they run in
  // parallel. Set differences use EXCEPT (one hash over each side) rather
  // than NOT EXISTS, which probes the index once per applicant: 9 lakh probes
  // took over 12 s even on a warm cache.
  const q = <T = unknown[]>(sql: Promise<T>) => sql;
  const [overCapacity, seatShared, seatCount, waiting, seatWithoutEligible, multipleSeats, needsNotMet, scribesOver, atCancelled] =
    await Promise.all([
      q(db.$queryRaw<unknown[]>`
        SELECT s.centre_id, s.shift, count(*)::int AS allocated, max(s.seat_number) AS max_seat, cs.seats
          FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
         WHERE s.run_id = ${runId}::uuid
         GROUP BY s.centre_id, s.shift, cs.seats
        HAVING count(*) > cs.seats OR max(s.seat_number) > cs.seats
         LIMIT 20`),
      q(db.$queryRaw<unknown[]>`
        SELECT centre_id, shift, seat_number, count(*)::int AS holders
          FROM seat_allocations WHERE run_id = ${runId}::uuid
         GROUP BY centre_id, shift, seat_number HAVING count(*) > 1 LIMIT 20`),
      db.seatAllocation.count({ where: { runId } }),
      // Eligible now but not in the active run: waiting for the next run.
      q(db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM (
          SELECT a.id FROM applications a WHERE a.status = 'ELIGIBLE'
          EXCEPT
          SELECT s.applicant_id FROM seat_allocations s WHERE s.run_id = ${runId}::uuid
        ) waiting`),
      // A seat held by someone who is not (or no longer) an eligible applicant.
      q(db.$queryRaw<unknown[]>`
        SELECT applicant_id::text FROM (
          SELECT s.applicant_id FROM seat_allocations s WHERE s.run_id = ${runId}::uuid
          EXCEPT
          SELECT a.id FROM applications a WHERE a.status = 'ELIGIBLE'
        ) extra LIMIT 20`),
      q(db.$queryRaw<unknown[]>`
        SELECT applicant_id::text, count(*)::int FROM seat_allocations WHERE run_id = ${runId}::uuid
         GROUP BY applicant_id HAVING count(*) > 1 LIMIT 20`),
      // Accessibility judged against the applicant's CURRENT needs.
      q(db.$queryRaw<unknown[]>`
        SELECT a.id::text, a.needs_ground_floor, a.needs_scribe, s.centre_id, s.shift, s.seat_number,
               cs.ground_floor_seats, s.needs_scribe AS seat_has_scribe
          FROM seat_allocations s
          JOIN applications a ON a.id = s.applicant_id
          JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
         WHERE s.run_id = ${runId}::uuid
           AND ( ((a.needs_ground_floor OR a.needs_scribe) AND s.seat_number > cs.ground_floor_seats)
              OR (a.needs_scribe AND NOT s.needs_scribe) )
         LIMIT 20`),
      q(db.$queryRaw<unknown[]>`
        SELECT s.centre_id, s.shift, count(*)::int AS scribes, cs.scribe_slots
          FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
         WHERE s.run_id = ${runId}::uuid AND s.needs_scribe
         GROUP BY s.centre_id, s.shift, cs.scribe_slots HAVING count(*) > cs.scribe_slots LIMIT 20`),
      // Scenario 3: a cancelled centre/shift holds nobody in the active run.
      q(db.$queryRaw<unknown[]>`
        SELECT s.centre_id, s.shift, count(*)::int AS seated
          FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
         WHERE s.run_id = ${runId}::uuid AND cs.cancelled_at IS NOT NULL
         GROUP BY s.centre_id, s.shift LIMIT 20`),
    ]);

  return [
    check('I2 no centre/shift has more candidates than seats', overCapacity),
    check('I2 no seat is given to two candidates', seatShared),
    check(
      'I3 every candidate in the run snapshot holds a seat (seats = eligible count)',
      seatCount === active.eligibleCount ? [] : [{ eligibleInSnapshot: active.eligibleCount, seats: seatCount }],
    ),
    check('I3 no candidate holds more than one seat', multipleSeats),
    check('I3 every seat belongs to an eligible candidate', seatWithoutEligible),
    check('I3 every accessibility need is met (ground floor, scribe)', needsNotMet),
    check('I3 scribes per centre/shift within scribe slots', scribesOver),
    check('I2 nobody is seated at a cancelled centre/shift', atCancelled),
    { name: `info: ${waiting[0].n} eligible candidate(s) are not in the active run and await the next run`, passed: true, violations: [] },
  ];
}
