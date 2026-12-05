import { now, type EventEnvelope, type SeatsAssignedV1 } from '@pariksha/shared';
import type { Db, Tx } from './db';

/**
 * Scoring's own copy of the roster (who sits which shift), built from
 * allocation's SeatsAssigned events. Scoring never reads allocation's
 * database, and keeps working when allocation is down.
 *
 * Each run's roster is stored separately (run_id, applicant_id), so batches of
 * an older and a newer run arriving interleaved or out of order cannot mix.
 * The CURRENT roster is the most recently completed run (by the run's own
 * completion time) whose batches have all arrived.
 */
export async function onSeatsAssigned(event: EventEnvelope, tx: Tx): Promise<void> {
  if (event.version !== 1) throw new Error(`unsupported SeatsAssigned version ${event.version}`);
  const p = event.payload as SeatsAssignedV1;

  await tx.$executeRaw`
    INSERT INTO roster_runs (run_id, run_completed_at, batch_count, batches_received, received_at)
    VALUES (${p.runId}::uuid, ${new Date(p.runCompletedAt)}, ${p.batchCount}, 0, ${now()})
    ON CONFLICT (run_id) DO NOTHING`;
  const inserted = await tx.$executeRaw`
    INSERT INTO roster_batches (run_id, batch_no) VALUES (${p.runId}::uuid, ${p.batchNo}) ON CONFLICT DO NOTHING`;
  if (inserted === 0) return; // this batch was already applied (a different event id for the same batch)

  const a = p.assignments;
  await tx.$executeRaw`
    INSERT INTO roster_entries (run_id, applicant_id, centre_id, shift, seat_number)
    SELECT ${p.runId}::uuid, id, c, s, n
      FROM unnest(${a.map((x) => x[0])}::uuid[], ${a.map((x) => x[1])}::text[], ${a.map((x) => x[2])}::int[], ${a.map((x) => x[3])}::int[]) AS t(id, c, s, n)
    ON CONFLICT DO NOTHING`;
  await tx.$executeRaw`UPDATE roster_runs SET batches_received = batches_received + 1 WHERE run_id = ${p.runId}::uuid`;
}

/** The current complete roster run, or null if none has fully arrived yet. */
export async function currentRosterRun(db: Db | Tx): Promise<{ runId: string; size: number } | null> {
  const rows = await db.$queryRaw<{ run_id: string }[]>`
    SELECT run_id::text FROM roster_runs WHERE batches_received = batch_count
     ORDER BY run_completed_at DESC LIMIT 1`;
  if (rows.length === 0) return null;
  const size = await db.rosterEntry.count({ where: { runId: rows[0].run_id } });
  return { runId: rows[0].run_id, size };
}

/** The candidate's shift on the current roster (null if not on it). */
export async function rosterShift(db: Db | Tx, runId: string, applicantId: string): Promise<number | null> {
  const e = await db.rosterEntry.findUnique({ where: { runId_applicantId: { runId, applicantId } }, select: { shift: true } });
  return e?.shift ?? null;
}
