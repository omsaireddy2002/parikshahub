import type { Db } from '../db';
import type { InvariantCheck } from '../allocation/invariants';
import type { Storage } from './storage';

/**
 * Admit card checks for the ACTIVE allocation run (invariant 8 and
 * Scenario 4's "no gaps, no duplicates").
 *
 * A candidate's card is "current" when it is PENDING or GENERATED. While a
 * batch is still being generated, PENDING cards are expected, so "all cards
 * generated" is reported as information; Scenario 4 asserts it separately
 * once generation has finished.
 */
export async function checkAdmitCardInvariants(db: Db, storage: Storage, opts: { checkObjects?: boolean } = {}): Promise<InvariantCheck[]> {
  const active = await db.allocationRun.findFirst({ where: { active: true } });
  if (!active) return [{ name: 'info: no active allocation run, so no admit cards are expected', passed: true, violations: [] }];
  const runId = active.id;
  const check = (name: string, violations: unknown[]): InvariantCheck => ({ name, passed: violations.length === 0, violations });

  // Cards are created asynchronously: the allocation worker consumes this
  // run's AllocationCompleted event and issues them. Until that has happened,
  // the seat/card comparison would report every seat as a gap.
  const issued = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n
      FROM outbox o JOIN processed_events p ON p.event_id = o.event_id AND p.consumer = 'allocation:AllocationCompleted'
     WHERE o.type = 'AllocationCompleted' AND o.envelope->'payload'->>'runId' = ${runId}`;
  if (issued[0].n === 0) {
    return [{ name: 'info: admit cards for the active run are still being created (AllocationCompleted not processed yet)', passed: true, violations: [] }];
  }

  const [seatWithoutCard, cardWithoutSeat, twoCurrent, wrongKey, pending] = await Promise.all([
    // Every seat in the active run has a current card for exactly that seat.
    db.$queryRaw<unknown[]>`
      SELECT applicant_id::text, centre_id, shift, seat_number FROM (
        SELECT applicant_id, centre_id, shift, seat_number FROM seat_allocations WHERE run_id = ${runId}::uuid
        EXCEPT
        SELECT applicant_id, centre_id, shift, seat_number FROM admit_cards WHERE status IN ('PENDING', 'GENERATED')
      ) gaps LIMIT 20`,
    // No current card for someone without that seat (it should be withdrawn or superseded).
    db.$queryRaw<unknown[]>`
      SELECT applicant_id::text, centre_id, shift, seat_number FROM (
        SELECT applicant_id, centre_id, shift, seat_number FROM admit_cards WHERE status IN ('PENDING', 'GENERATED')
        EXCEPT
        SELECT applicant_id, centre_id, shift, seat_number FROM seat_allocations WHERE run_id = ${runId}::uuid
      ) stale LIMIT 20`,
    db.$queryRaw<unknown[]>`
      SELECT applicant_id::text, count(*)::int FROM admit_cards WHERE status IN ('PENDING', 'GENERATED')
       GROUP BY applicant_id HAVING count(*) > 1 LIMIT 20`,
    db.$queryRaw<unknown[]>`
      SELECT id::text, object_key FROM admit_cards
       WHERE status = 'GENERATED' AND object_key IS DISTINCT FROM applicant_id::text || '/v' || version || '.pdf' LIMIT 20`,
    db.admitCard.count({ where: { status: 'PENDING' } }),
  ]);

  const checks = [
    check('I8 every seat in the active run has a current admit card for that exact seat (no gaps)', seatWithoutCard),
    check('I8 no current admit card without a matching seat (replaced cards are superseded or withdrawn)', cardWithoutSeat),
    check('I8 at most one current admit card per candidate (no duplicates)', twoCurrent),
    check('I8 every generated card has its deterministic object key', wrongKey),
    { name: `info: ${pending} admit card(s) still PENDING generation`, passed: true, violations: [] as unknown[] },
  ];

  if (opts.checkObjects) {
    // HEAD every current generated card's PDF in object storage, 32 at a time.
    const keys = await db.admitCard.findMany({ where: { status: 'GENERATED' }, select: { objectKey: true } });
    const missing: string[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: 32 }, async () => {
        while (next < keys.length) {
          const key = keys[next++].objectKey!;
          if (!(await storage.cardExists(key))) missing.push(key);
        }
      }),
    );
    checks.push(check(`I8 every generated card's PDF exists in object storage (${keys.length} checked)`, missing.slice(0, 20)));
  }
  return checks;
}

