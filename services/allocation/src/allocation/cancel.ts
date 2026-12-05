import { createHash } from 'node:crypto';
import type { Queue } from 'bullmq';
import {
  EVENT_TYPES,
  createEvent,
  enqueue,
  logger,
  now,
  PRIORITY,
  writeOutbox,
  writeOutboxMany,
  type AllocationCompletedV1,
  type CandidatesMovedV1,
  type TracedJobData,
} from '@pariksha/shared';
import type { Db, Tx } from '../db';
import { resultHash, type CentreShiftInput } from './algorithm';
import type { RunJob } from './queue';
import { relocate, slotKey, type Move, type PreviousSeat, type RelocationResult } from './relocate';
import { ALLOCATION_LOCK, insertPlacements, validateRun, writeSeatsAssigned } from './run';

/**
 * Centre cancellation (Scenario 3), against the database.
 *
 * The controller cancels a centre (every shift, or one shift) with a reason.
 * A job on the allocation runs queue (same advisory lock as allocation runs,
 * so nothing else changes seats meanwhile) then, in ONE transaction:
 *   - reads the active run's seats and runs the pure relocate() function,
 *   - writes a new run DERIVED from it (every unaffected seat copied unchanged,
 *     the moved candidates' new seats), validates it, makes it ACTIVE,
 *   - marks the centre/shifts cancelled, records every move (seat_moves),
 *   - writes AllocationCompleted (allocation's own worker reissues the moved
 *     candidates' admit cards on the URGENT queue), SeatsAssigned (scoring's
 *     roster) and CandidatesMoved (notifications tells each moved candidate once).
 * If anyone cannot be placed, nothing changes and the cancellation is FAILED
 * with a report. The previous run is kept as history.
 */

const RELOCATION_VERSION = 'relocate-v1';
const MOVES_PER_EVENT = 1000;

export class CancellationRefused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export async function requestCancellation(
  db: Db,
  queue: Queue<TracedJobData<RunJob>>,
  input: { centreId?: unknown; shift?: unknown; reason?: unknown },
) {
  const centreId = String(input.centreId ?? '');
  const shift = input.shift === undefined || input.shift === null ? null : Number(input.shift);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new CancellationRefused('a reason (at least 5 characters) is required');
  if (shift !== null && ![1, 2, 3].includes(shift)) throw new CancellationRefused('shift must be 1, 2 or 3 (or omitted for every shift)');
  const slots = await db.centreShift.findMany({ where: { centreId, ...(shift !== null ? { shift } : {}) } });
  if (slots.length === 0) throw new CancellationRefused(`no such centre${shift !== null ? '/shift' : ''}: ${centreId}`, 404);
  if (slots.every((s) => s.cancelledAt)) throw new CancellationRefused('already cancelled', 409);
  if (!(await db.allocationRun.findFirst({ where: { active: true } }))) throw new CancellationRefused('there is no active allocation to change', 409);

  const c = await db.centreCancellation.create({ data: { centreId, shift, reason, status: 'QUEUED', requestedAt: now() } });
  // A cancellation is urgent (the exam is days away): ahead of any queued bulk run.
  await enqueue(queue, 'cancel', { runId: '', cancellationId: c.id }, { jobId: `cancel-${c.id}`, priority: PRIORITY.URGENT });
  return c;
}

/** Every seat of a run, keyset-paged (9 lakh rows in pages of 50,000). */
export async function readSeats(db: Db | Tx, runId: string): Promise<PreviousSeat[]> {
  const out: PreviousSeat[] = [];
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const page = await db.$queryRaw<
      { applicant_id: string; centre_id: string; shift: number; seat_number: number; district_code: string; preference_rank: number | null; needs_ground_floor: boolean; needs_scribe: boolean }[]
    >`
      SELECT applicant_id::text, centre_id, shift, seat_number, district_code, preference_rank, needs_ground_floor, needs_scribe
        FROM seat_allocations WHERE run_id = ${runId}::uuid AND applicant_id > ${after}::uuid
       ORDER BY applicant_id LIMIT 50000`;
    for (const r of page) {
      out.push({
        applicantId: r.applicant_id,
        centreId: r.centre_id,
        shift: r.shift,
        seatNumber: r.seat_number,
        districtCode: r.district_code,
        preferenceRank: r.preference_rank,
        needsGroundFloor: r.needs_ground_floor,
        needsScribe: r.needs_scribe,
      });
    }
    if (page.length < 50000) break;
    after = page[page.length - 1].applicant_id;
  }
  return out;
}

async function allCentreShifts(db: Db | Tx): Promise<CentreShiftInput[]> {
  const rows = await db.$queryRaw<{ centre_id: string; district_code: string; shift: number; seats: number; ground_floor_seats: number; scribe_slots: number }[]>`
    SELECT cs.centre_id, c.district_code, cs.shift, cs.seats, cs.ground_floor_seats, cs.scribe_slots
      FROM centre_shifts cs JOIN centres c ON c.id = cs.centre_id`;
  return rows.map((r) => ({ centreId: r.centre_id, districtCode: r.district_code, shift: r.shift, seats: r.seats, groundFloorSeats: r.ground_floor_seats, scribeSlots: r.scribe_slots }));
}

/** Application data (preferences, needs, time) of the candidates sitting in the given slots. */
async function moverInputs(db: Db | Tx, seats: PreviousSeat[], cancelled: ReadonlySet<string>) {
  const ids = seats.filter((s) => cancelled.has(slotKey(s.centreId, s.shift))).map((s) => s.applicantId);
  if (ids.length === 0) return [];
  const rows = await db.$queryRaw<{ id: string; applied_at: Date; district_prefs: string[]; needs_ground_floor: boolean; needs_scribe: boolean }[]>`
    SELECT id::text, applied_at, district_prefs, needs_ground_floor, needs_scribe FROM applications WHERE id = ANY(${ids}::uuid[])`;
  return rows.map((r) => ({ id: r.id, appliedAt: r.applied_at.toISOString(), districtPrefs: r.district_prefs, needsGroundFloor: r.needs_ground_floor, needsScribe: r.needs_scribe }));
}

/** The derivation itself: what relocate() is given, and what it returned. Used to apply and to re-derive. */
export async function derive(db: Db | Tx, previousRunId: string, cancelledSlots: string[], earlierCancelled: string[]) {
  const seats = await readSeats(db, previousRunId);
  const centreShifts = await allCentreShifts(db);
  const cancelled = new Set([...earlierCancelled, ...cancelledSlots]);
  const inputs = await moverInputs(db, seats, cancelled);
  const result = relocate(seats, centreShifts, cancelled, inputs);
  return { result, hash: resultHash(result.placements), movesHash: movesHash(result.moves) };
}

function movesHash(moves: Move[]): string {
  const h = createHash('sha256');
  for (const m of [...moves].sort((a, b) => (a.applicantId < b.applicantId ? -1 : 1))) {
    h.update(`${m.applicantId}|${m.kind}|${m.from.centreId}|${m.from.shift}|${m.from.seatNumber}|${m.to.centreId}|${m.to.shift}|${m.to.seatNumber}\n`);
  }
  return h.digest('hex');
}

export async function executeCancellation(db: Db, cancellationId: string): Promise<'completed' | 'failed' | 'already_done'> {
  const c = await db.centreCancellation.findUnique({ where: { id: cancellationId } });
  if (!c) throw new Error(`cancellation ${cancellationId} not found`);
  if (c.status !== 'QUEUED') return 'already_done';

  const outcome = await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ALLOCATION_LOCK}))`;
      const fresh = await tx.centreCancellation.findUniqueOrThrow({ where: { id: cancellationId } });
      if (fresh.status !== 'QUEUED') return 'already_done' as const;
      const previous = await tx.allocationRun.findFirst({ where: { active: true } });
      if (!previous) return fail(tx, cancellationId, 'there is no active allocation run');

      const slots = await tx.centreShift.findMany({ where: { centreId: c.centreId, ...(c.shift !== null ? { shift: c.shift } : {}), cancelledAt: null } });
      if (slots.length === 0) return fail(tx, cancellationId, 'already cancelled');
      const cancelledSlots = slots.map((s) => slotKey(s.centreId, s.shift)).sort();
      const earlier = (await tx.centreShift.findMany({ where: { cancelledAt: { not: null } } })).map((s) => slotKey(s.centreId, s.shift)).sort();

      const started = Date.now();
      const { result, hash } = await derive(tx, previous.id, cancelledSlots, earlier);
      if (!result.ok) return fail(tx, cancellationId, 'some candidates cannot be moved: nothing was changed', { unplaced: result.unplaced.slice(0, 100), unplacedCount: result.unplaced.length });

      const at = now();
      const run = await tx.allocationRun.create({
        data: {
          status: 'RUNNING',
          kind: 'CANCELLATION',
          derivedFromRunId: previous.id,
          requestedAt: c.requestedAt,
          startedAt: at,
          snapshotAt: at,
          attempts: 1,
        },
      });
      const moved = result.moves.map((m) => m.applicantId);
      // Everyone who does not move keeps their seat row exactly (copied set-based).
      await tx.$executeRaw`
        INSERT INTO seat_allocations (run_id, applicant_id, centre_id, shift, seat_number, district_code, preference_rank, needs_ground_floor, needs_scribe)
        SELECT ${run.id}::uuid, applicant_id, centre_id, shift, seat_number, district_code, preference_rank, needs_ground_floor, needs_scribe
          FROM seat_allocations
         WHERE run_id = ${previous.id}::uuid AND NOT (applicant_id = ANY(${moved}::uuid[]))`;
      await insertPlacements(tx, run.id, result.moves.map((m) => m.to));
      const violations = await validateRun(tx, run.id);
      const leftAtCancelled = await tx.$queryRaw<unknown[]>`
        SELECT applicant_id::text FROM seat_allocations WHERE run_id = ${run.id}::uuid
           AND (centre_id || '|' || shift) = ANY(${cancelledSlots}::text[]) LIMIT 5`;
      if (violations.length > 0 || leftAtCancelled.length > 0) throw new Error(`derived run failed validation: ${JSON.stringify({ violations, leftAtCancelled })}`);

      await tx.centreShift.updateMany({ where: { centreId: c.centreId, ...(c.shift !== null ? { shift: c.shift } : {}), cancelledAt: null }, data: { cancelledAt: at, cancelReason: c.reason } });
      const reasonText = (m: Move) =>
        m.kind === 'CENTRE_CANCELLED'
          ? `centre ${c.centreId}${c.shift !== null ? ` shift ${c.shift}` : ''} cancelled: ${c.reason}`
          : `seat number changed (same centre and shift) to free a ground-floor seat after centre ${c.centreId} was cancelled`;
      await insertMoves(tx, run.id, cancellationId, result.moves, reasonText);

      const summary = summarise(result, cancelledSlots, earlier);
      await tx.allocationRun.updateMany({ where: { active: true }, data: { active: false } });
      await tx.allocationRun.update({
        where: { id: run.id },
        data: {
          status: 'COMPLETED',
          active: true,
          completedAt: at,
          inputHash: createHash('sha256').update(`${RELOCATION_VERSION}|${previous.resultHash}|${cancelledSlots.join(',')}|${earlier.join(',')}`).digest('hex'),
          resultHash: hash,
          eligibleCount: previous.eligibleCount,
          allocatedCount: result.placements.length,
          outsidePreferenceCount: (previous.outsidePreferenceCount ?? 0) + summary.movedOutsidePreference,
          accessibilityCount: previous.accessibilityCount,
          summary: { derivedFrom: previous.id, cancellationId, ...summary } as object,
        },
      });
      await tx.centreCancellation.update({
        where: { id: cancellationId },
        data: { status: 'COMPLETED', completedAt: at, previousRunId: previous.id, runId: run.id, movedCount: result.moves.length, summary: summary as object },
      });

      const completed: AllocationCompletedV1 = {
        runId: run.id,
        inputHash: '',
        resultHash: hash,
        eligibleCount: previous.eligibleCount ?? result.placements.length,
        allocatedCount: result.placements.length,
        outsidePreferenceCount: (previous.outsidePreferenceCount ?? 0) + summary.movedOutsidePreference,
        accessibilityCount: previous.accessibilityCount ?? 0,
        completedAt: at.toISOString(),
      };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.AllocationCompleted, version: 1, producer: 'allocation', payload: completed }));
      await writeSeatsAssigned(tx, run.id, at, result.placements);
      await writeCandidatesMoved(tx, { cancellationId, runId: run.id, centreId: c.centreId, shift: c.shift, reason: c.reason }, result.moves);
      logger.info('centre cancellation applied', { cancellationId, centreId: c.centreId, shift: c.shift, moved: result.moves.length, runId: run.id, ms: Date.now() - started });
      return 'completed' as const;
    },
    { timeout: 30 * 60_000, maxWait: 60_000 },
  );
  if (outcome === 'completed') await db.$executeRawUnsafe('ANALYZE seat_allocations');
  return outcome;
}

async function fail(tx: Tx, id: string, error: string, report: object = {}) {
  await tx.centreCancellation.update({ where: { id }, data: { status: 'FAILED', completedAt: now(), summary: { error, ...report } } });
  logger.error('centre cancellation failed', { cancellationId: id, error, ...report });
  return 'failed' as const;
}

function summarise(result: RelocationResult, cancelledSlots: string[], earlierCancelled: string[]) {
  const cancelledMoves = result.moves.filter((m) => m.kind === 'CENTRE_CANCELLED');
  return {
    cancelledSlots,
    earlierCancelled,
    centreCancelled: cancelledMoves.length,
    seatRenumbered: result.moves.length - cancelledMoves.length,
    movedOutsidePreference: cancelledMoves.filter((m) => m.to.preferenceRank === null).length,
    shiftChanged: cancelledMoves.filter((m) => m.to.shift !== m.from.shift).length,
    byPreferenceRank: {
      first: cancelledMoves.filter((m) => m.to.preferenceRank === 1).length,
      second: cancelledMoves.filter((m) => m.to.preferenceRank === 2).length,
      third: cancelledMoves.filter((m) => m.to.preferenceRank === 3).length,
      outside: cancelledMoves.filter((m) => m.to.preferenceRank === null).length,
    },
  };
}

async function insertMoves(tx: Tx, runId: string, cancellationId: string, moves: Move[], reasonText: (m: Move) => string) {
  for (let i = 0; i < moves.length; i += 5000) {
    const part = moves.slice(i, i + 5000);
    await tx.$executeRaw`
      INSERT INTO seat_moves (run_id, applicant_id, cancellation_id, kind, reason, from_centre_id, from_shift, from_seat, to_centre_id, to_shift, to_seat, preference_rank)
      SELECT ${runId}::uuid, a, ${cancellationId}::uuid, k, r, fc, fs, fn, tc, ts, tn, p
        FROM unnest(${part.map((m) => m.applicantId)}::uuid[], ${part.map((m) => m.kind)}::text[], ${part.map(reasonText)}::text[],
                    ${part.map((m) => m.from.centreId)}::text[], ${part.map((m) => m.from.shift)}::int[], ${part.map((m) => m.from.seatNumber)}::int[],
                    ${part.map((m) => m.to.centreId)}::text[], ${part.map((m) => m.to.shift)}::int[], ${part.map((m) => m.to.seatNumber)}::int[],
                    ${part.map((m) => m.to.preferenceRank)}::int[]) AS t(a, k, r, fc, fs, fn, tc, ts, tn, p)`;
  }
}

async function writeCandidatesMoved(tx: Tx, head: Omit<CandidatesMovedV1, 'batchNo' | 'batchCount' | 'moves'>, moves: Move[]) {
  if (moves.length === 0) return;
  const info = await tx.$queryRaw<{ id: string; roll_number: string }[]>`
    SELECT id::text, roll_number FROM applications WHERE id = ANY(${moves.map((m) => m.applicantId)}::uuid[])`;
  const roll = new Map(info.map((r) => [r.id, r.roll_number]));
  const centres = new Map((await tx.centre.findMany({ select: { id: true, name: true } })).map((c) => [c.id, c.name]));
  const batchCount = Math.ceil(moves.length / MOVES_PER_EVENT);
  const events = Array.from({ length: batchCount }, (_, batchNo) =>
    createEvent<CandidatesMovedV1>({
      type: EVENT_TYPES.CandidatesMoved,
      version: 1,
      producer: 'allocation',
      payload: {
        ...head,
        batchNo,
        batchCount,
        moves: moves.slice(batchNo * MOVES_PER_EVENT, (batchNo + 1) * MOVES_PER_EVENT).map((m) => ({
          applicantId: m.applicantId,
          rollNumber: roll.get(m.applicantId) ?? '',
          kind: m.kind,
          from: m.from,
          to: { centreId: m.to.centreId, centreName: centres.get(m.to.centreId) ?? m.to.centreId, districtCode: m.to.districtCode, shift: m.to.shift, seatNumber: m.to.seatNumber },
        })),
      },
    }),
  );
  await writeOutboxMany(tx, events);
}

/**
 * Re-derive a completed cancellation from the run it was applied to, the same
 * cancelled slots and the applicants' data, and compare with what was stored.
 */
export async function rederive(db: Db, cancellationId: string) {
  const c = await db.centreCancellation.findUnique({ where: { id: cancellationId } });
  if (!c || c.status !== 'COMPLETED' || !c.previousRunId || !c.runId) return null;
  const s = c.summary as { cancelledSlots: string[]; earlierCancelled: string[] };
  const again = await derive(db, c.previousRunId, s.cancelledSlots, s.earlierCancelled);
  const stored = await db.allocationRun.findUniqueOrThrow({ where: { id: c.runId } });
  const storedMoves = await db.seatMove.findMany({ where: { runId: c.runId } });
  const storedMovesHash = movesHash(
    storedMoves.map((m) => ({
      applicantId: m.applicantId,
      kind: m.kind as Move['kind'],
      from: { centreId: m.fromCentreId, shift: m.fromShift, seatNumber: m.fromSeat },
      to: { centreId: m.toCentreId, shift: m.toShift, seatNumber: m.toSeat } as Move['to'],
    })),
  );
  return {
    cancellationId,
    stored: { resultHash: stored.resultHash, movesHash: storedMovesHash, moved: storedMoves.length },
    rederived: { resultHash: again.hash, movesHash: again.movesHash, moved: again.result.moves.length },
    identical: stored.resultHash === again.hash && storedMovesHash === again.movesHash,
  };
}
