import {
  EVENT_TYPES,
  createEvent,
  logger,
  now,
  writeOutbox,
  writeOutboxMany,
  type AllocationCompletedV1,
  type SeatsAssignedV1,
} from '@pariksha/shared';
import type { Db, Tx } from '../db';
import { allocate, inputHash, resultHash, type ApplicantInput, type CentreShiftInput, type Placement } from './algorithm';

/**
 * Running an allocation against the database.
 *
 * All-or-nothing: the snapshot read, every seat row, the validation, the
 * switch of the ACTIVE run and the AllocationCompleted outbox row happen in
 * ONE transaction. If the worker is killed half-way, Postgres rolls the whole
 * transaction back (no partial rows survive), BullMQ hands the job to another
 * worker, and the deterministic algorithm recomputes the identical result.
 *
 * Only one run at a time: the transaction takes a Postgres advisory lock
 * first, so a second run waits until the first has committed or rolled back.
 */

export const ALLOCATION_LOCK = 'parikshahub:allocation-run';
const INSERT_CHUNK = 10_000;
const READ_PAGE = 50_000;
/** Seats per SeatsAssigned event: 9 lakh seats = 900 events of about 70 KB. */
const SEATS_PER_EVENT = 1_000;

/** Thrown when the run cannot succeed on this data (retrying will not help). */
export class AllocationFailed extends Error {
  constructor(
    message: string,
    readonly report: unknown,
  ) {
    super(message);
  }
}

export async function readSnapshot(tx: Tx): Promise<{ applicants: ApplicantInput[]; centreShifts: CentreShiftInput[] }> {
  // Keyset pagination keeps each query (and its memory) bounded at 9 lakh rows.
  const applicants: ApplicantInput[] = [];
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await tx.$queryRaw<
      { id: string; applied_at: Date; district_prefs: string[]; needs_ground_floor: boolean; needs_scribe: boolean }[]
    >`
      SELECT id::text, applied_at, district_prefs, needs_ground_floor, needs_scribe
        FROM applications
       WHERE status = 'ELIGIBLE' AND id > ${after}::uuid
       ORDER BY id
       LIMIT ${READ_PAGE}`;
    for (const r of page) {
      applicants.push({
        id: r.id,
        appliedAt: r.applied_at.toISOString(),
        districtPrefs: r.district_prefs,
        needsGroundFloor: r.needs_ground_floor,
        needsScribe: r.needs_scribe,
      });
    }
    if (page.length < READ_PAGE) break;
    after = page[page.length - 1].id;
  }

  const rows = await tx.$queryRaw<
    { centre_id: string; district_code: string; shift: number; seats: number; ground_floor_seats: number; scribe_slots: number }[]
  >`
    SELECT cs.centre_id, c.district_code, cs.shift, cs.seats, cs.ground_floor_seats, cs.scribe_slots
      FROM centre_shifts cs JOIN centres c ON c.id = cs.centre_id
     WHERE cs.cancelled_at IS NULL`; // a cancelled centre/shift takes nobody (Scenario 3)
  const centreShifts = rows.map((r) => ({
    centreId: r.centre_id,
    districtCode: r.district_code,
    shift: r.shift,
    seats: r.seats,
    groundFloorSeats: r.ground_floor_seats,
    scribeSlots: r.scribe_slots,
  }));
  return { applicants, centreShifts };
}

/** Bulk insert with one parameter per column (unnest), 10,000 rows per statement. */
export async function insertPlacements(tx: Tx, runId: string, placements: Placement[], onChunk?: (inserted: number) => void) {
  for (let i = 0; i < placements.length; i += INSERT_CHUNK) {
    const chunk = placements.slice(i, i + INSERT_CHUNK);
    await tx.$executeRaw`
      INSERT INTO seat_allocations
        (run_id, applicant_id, centre_id, shift, seat_number, district_code, preference_rank, needs_ground_floor, needs_scribe)
      SELECT ${runId}::uuid, a, c, s, n, d, r, g, w
        FROM unnest(
          ${chunk.map((p) => p.applicantId)}::uuid[],
          ${chunk.map((p) => p.centreId)}::text[],
          ${chunk.map((p) => p.shift)}::int[],
          ${chunk.map((p) => p.seatNumber)}::int[],
          ${chunk.map((p) => p.districtCode)}::text[],
          ${chunk.map((p) => p.preferenceRank)}::int[],
          ${chunk.map((p) => p.needsGroundFloor)}::boolean[],
          ${chunk.map((p) => p.needsScribe)}::boolean[]
        ) AS t(a, c, s, n, d, r, g, w)`;
    onChunk?.(i + chunk.length);
  }
}

/**
 * Set-based check of everything the unique keys and CHECK constraint cannot
 * express, run inside the same transaction before commit: if it finds
 * anything, the transaction is rolled back and nobody ever sees the rows.
 * One query over the run instead of a trigger firing 9 lakh times.
 */
export async function validateRun(tx: Tx, runId: string): Promise<{ check: string; rows: unknown[] }[]> {
  const overCapacity = await tx.$queryRaw<unknown[]>`
    SELECT s.centre_id, s.shift, count(*)::int AS allocated, max(s.seat_number) AS max_seat, cs.seats
      FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
     WHERE s.run_id = ${runId}::uuid
     GROUP BY s.centre_id, s.shift, cs.seats
    HAVING count(*) > cs.seats OR max(s.seat_number) > cs.seats
     LIMIT 20`;
  const notGroundFloor = await tx.$queryRaw<unknown[]>`
    SELECT s.applicant_id::text, s.centre_id, s.shift, s.seat_number, cs.ground_floor_seats
      FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
     WHERE s.run_id = ${runId}::uuid AND s.needs_ground_floor AND s.seat_number > cs.ground_floor_seats
     LIMIT 20`;
  const scribesOver = await tx.$queryRaw<unknown[]>`
    SELECT s.centre_id, s.shift, count(*)::int AS scribes, cs.scribe_slots
      FROM seat_allocations s JOIN centre_shifts cs ON cs.centre_id = s.centre_id AND cs.shift = s.shift
     WHERE s.run_id = ${runId}::uuid AND s.needs_scribe
     GROUP BY s.centre_id, s.shift, cs.scribe_slots
    HAVING count(*) > cs.scribe_slots
     LIMIT 20`;
  return [
    { check: 'centre/shift over capacity', rows: overCapacity },
    { check: 'accessibility candidate not on a ground-floor seat', rows: notGroundFloor },
    { check: 'more scribes than scribe slots', rows: scribesOver },
  ].filter((v) => v.rows.length > 0);
}

export interface RunOptions {
  /** Test hook: called after each inserted chunk (tests throw here to simulate a crash). */
  onChunkInserted?: (inserted: number) => void;
}

/**
 * Execute run `runId`. Safe to call again for the same run (retry after a
 * crash): a COMPLETED or FAILED run is left alone, and a half-done attempt
 * left nothing behind because it never committed.
 */
export async function executeRun(db: Db, runId: string, opts: RunOptions = {}): Promise<'completed' | 'failed' | 'already_done'> {
  const run = await db.allocationRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error(`allocation run ${runId} not found`);
  if (run.status === 'COMPLETED' || run.status === 'FAILED') return 'already_done';

  await db.allocationRun.update({
    where: { id: runId },
    data: { status: 'RUNNING', startedAt: now(), attempts: { increment: 1 } },
  });

  try {
    await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ALLOCATION_LOCK}))`;
        const started = Date.now();
        const snapshotAt = now();
        const { applicants, centreShifts } = await readSnapshot(tx);
        const inHash = inputHash(applicants, centreShifts);
        logger.info('allocation snapshot read', { runId, applicants: applicants.length, centreShifts: centreShifts.length, ms: Date.now() - started });

        const result = allocate(applicants, centreShifts);
        logger.info('allocation computed', { runId, ok: result.ok, allocated: result.stats.allocated, ms: Date.now() - started });
        if (!result.ok) {
          throw new AllocationFailed('some candidates could not be placed', {
            unplacedCount: result.unplaced.length,
            byNeed: countBy(result.unplaced.map((u) => u.need)),
            firstUnplaced: result.unplaced.slice(0, 100),
            inputHash: inHash,
            stats: result.stats,
          });
        }

        await insertPlacements(tx, runId, result.placements, opts.onChunkInserted);
        logger.info('allocation rows inserted', { runId, rows: result.placements.length, ms: Date.now() - started });

        const violations = await validateRun(tx, runId);
        if (violations.length > 0) throw new AllocationFailed('allocation failed validation', { violations });

        const outHash = resultHash(result.placements);
        const completedAt = now();
        await tx.allocationRun.updateMany({ where: { active: true }, data: { active: false } });
        await tx.allocationRun.update({
          where: { id: runId },
          data: {
            status: 'COMPLETED',
            active: true,
            completedAt,
            snapshotAt,
            inputHash: inHash,
            resultHash: outHash,
            eligibleCount: result.stats.eligible,
            allocatedCount: result.stats.allocated,
            outsidePreferenceCount: result.stats.byPreferenceRank.outside,
            accessibilityCount: result.stats.accessibility,
            summary: { byPreferenceRank: result.stats.byPreferenceRank, perDistrict: result.stats.perDistrict } as object,
          },
        });
        const payload: AllocationCompletedV1 = {
          runId,
          inputHash: inHash,
          resultHash: outHash,
          eligibleCount: result.stats.eligible,
          allocatedCount: result.stats.allocated,
          outsidePreferenceCount: result.stats.byPreferenceRank.outside,
          accessibilityCount: result.stats.accessibility,
          completedAt: completedAt.toISOString(),
        };
        await writeOutbox(tx, createEvent({ type: EVENT_TYPES.AllocationCompleted, version: 1, producer: 'allocation', payload }));

        // The roster for other services (scoring needs each candidate's shift), in
        // the same transaction: it exists if and only if this run became ACTIVE.
        await writeSeatsAssigned(tx, runId, completedAt, result.placements);
        logger.info('allocation completed', { runId, resultHash: outHash, ms: Date.now() - started });
      },
      { timeout: 30 * 60_000, maxWait: 60_000 },
    );
    // Fresh statistics after writing up to 9 lakh rows, so later queries
    // (seat lookups, invariant checks) get sensible plans straight away.
    await db.$executeRawUnsafe('ANALYZE seat_allocations');
    return 'completed';
  } catch (err) {
    if (!(err instanceof AllocationFailed)) throw err; // crash/DB error: let the queue retry
    // The data cannot be allocated as it stands: fail loudly, with the report.
    await db.allocationRun.update({
      where: { id: runId },
      data: { status: 'FAILED', completedAt: now(), summary: { error: err.message, report: err.report } as object },
    });
    logger.error('allocation run failed', { runId, error: err.message, report: err.report });
    return 'failed';
  }
}

/** The whole roster of a run as SeatsAssigned events (1,000 seats each), into the outbox. */
export async function writeSeatsAssigned(tx: Tx, runId: string, completedAt: Date, placements: readonly Placement[]) {
  const sorted = [...placements].sort((a, b) => (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0));
  const batchCount = Math.ceil(sorted.length / SEATS_PER_EVENT);
  const seatEvents = Array.from({ length: batchCount }, (_, batchNo) =>
    createEvent<SeatsAssignedV1>({
      type: EVENT_TYPES.SeatsAssigned,
      version: 1,
      producer: 'allocation',
      payload: {
        runId,
        runCompletedAt: completedAt.toISOString(),
        batchNo,
        batchCount,
        assignments: sorted
          .slice(batchNo * SEATS_PER_EVENT, (batchNo + 1) * SEATS_PER_EVENT)
          .map((p) => [p.applicantId, p.centreId, p.shift, p.seatNumber] as [string, string, number, number]),
      },
    }),
  );
  for (let i = 0; i < seatEvents.length; i += 100) await writeOutboxMany(tx, seatEvents.slice(i, i + 100));
}

function countBy(items: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[i] = (out[i] ?? 0) + 1;
  return out;
}
