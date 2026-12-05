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
 * "Every eligible candidate holds exactly one seat" applies to candidates who
 * were eligible when the active run took its snapshot. Anyone who became
 * eligible later is reported separately (they need the next run), not as a
 * violation.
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

  const overCapacity = await db.$queryRaw<unknown[]>`
    SELECT s.centre_id, s.shift, count(*)::int AS allocated, max(s.seat_number) AS max_seat, cs.seats
      FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
     WHERE s.run_id = ${runId}::uuid
     GROUP BY s.centre_id, s.shift, cs.seats
    HAVING count(*) > cs.seats OR max(s.seat_number) > cs.seats
     LIMIT 20`;

  const seatShared = await db.$queryRaw<unknown[]>`
    SELECT centre_id, shift, seat_number, count(*)::int AS holders
      FROM seat_allocations WHERE run_id = ${runId}::uuid
     GROUP BY centre_id, shift, seat_number HAVING count(*) > 1 LIMIT 20`;

  // Eligible at snapshot time but without a seat.
  const unallocated = await db.$queryRaw<unknown[]>`
    SELECT a.id::text
      FROM applications a
     WHERE a.status = 'ELIGIBLE' AND a.fee_settled_at <= ${active.snapshotAt}
       AND NOT EXISTS (SELECT 1 FROM seat_allocations s WHERE s.run_id = ${runId}::uuid AND s.applicant_id = a.id)
     LIMIT 20`;

  // A seat held by someone who is not (or no longer) an eligible applicant.
  const seatWithoutEligible = await db.$queryRaw<unknown[]>`
    SELECT s.applicant_id::text
      FROM seat_allocations s LEFT JOIN applications a ON a.id = s.applicant_id
     WHERE s.run_id = ${runId}::uuid AND (a.id IS NULL OR a.status <> 'ELIGIBLE')
     LIMIT 20`;

  const multipleSeats = await db.$queryRaw<unknown[]>`
    SELECT applicant_id::text, count(*)::int FROM seat_allocations WHERE run_id = ${runId}::uuid
     GROUP BY applicant_id HAVING count(*) > 1 LIMIT 20`;

  // Accessibility judged against the applicant's CURRENT needs.
  const needsNotMet = await db.$queryRaw<unknown[]>`
    SELECT a.id::text, a.needs_ground_floor, a.needs_scribe, s.centre_id, s.shift, s.seat_number,
           cs.ground_floor_seats, s.needs_scribe AS seat_has_scribe
      FROM seat_allocations s
      JOIN applications a ON a.id = s.applicant_id
      JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
     WHERE s.run_id = ${runId}::uuid
       AND ( ((a.needs_ground_floor OR a.needs_scribe) AND s.seat_number > cs.ground_floor_seats)
          OR (a.needs_scribe AND NOT s.needs_scribe) )
     LIMIT 20`;

  const scribesOver = await db.$queryRaw<unknown[]>`
    SELECT s.centre_id, s.shift, count(*)::int AS scribes, cs.scribe_slots
      FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
     WHERE s.run_id = ${runId}::uuid AND s.needs_scribe
     GROUP BY s.centre_id, s.shift, cs.scribe_slots HAVING count(*) > cs.scribe_slots LIMIT 20`;

  const lateEligible = await db.application.count({
    where: { status: 'ELIGIBLE', feeSettledAt: { gt: active.snapshotAt ?? new Date(0) } },
  });

  return [
    check('I2 no centre/shift has more candidates than seats', overCapacity),
    check('I2 no seat is given to two candidates', seatShared),
    check('I3 every candidate eligible at the snapshot holds a seat', unallocated),
    check('I3 no candidate holds more than one seat', multipleSeats),
    check('I3 every seat belongs to an eligible candidate', seatWithoutEligible),
    check('I3 every accessibility need is met (ground floor, scribe)', needsNotMet),
    check('I3 scribes per centre/shift within scribe slots', scribesOver),
    { name: `info: ${lateEligible} candidate(s) became eligible after the active run and await the next run`, passed: true, violations: [] },
  ];
}
