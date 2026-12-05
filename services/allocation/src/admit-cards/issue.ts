import { createHash } from 'node:crypto';
import {
  EVENT_TYPES,
  createEvent,
  now,
  writeOutboxMany,
  type AdmitCardWithdrawnV1,
  type AllocationCompletedV1,
  type EventEnvelope,
} from '@pariksha/shared';
import type { AdmitCard } from '../../generated/prisma';
import type { Db, Tx } from '../db';
import type { AdmitCardConfig } from './config';
import { enqueueBatch, enqueueUrgentCard, type CardQueues } from './queues';
import { toRecord, type StatusCache } from './status-cache';
import type { Storage } from './storage';

/**
 * Creating admit cards (all set-based SQL, inside the caller's transaction).
 *
 * When an allocation run becomes ACTIVE (AllocationCompleted, consumed by
 * allocation's own worker through the idempotent consumer):
 *   1. WITHDRAW current cards of candidates who have no seat in the new run;
 *   2. SUPERSEDE current cards whose centre/shift/seat changed;
 *   3. create a PENDING card (next version) for every seated candidate who now
 *      has no current card, numbered into chunks for bulk generation.
 * Candidates whose seat did not change keep their card: a re-run that gives
 * the same result reissues nothing.
 *
 * A run DERIVED from a centre cancellation (Scenario 3) moves a few hundred
 * candidates three days before the exam: their old cards end with the move's
 * own reason (shown by the QR check), and their new cards go on the URGENT
 * queue, one job per card, so they never wait behind a bulk run.
 *
 * The partial unique index (one PENDING/GENERATED card per candidate) means a
 * bug here would fail the transaction rather than create two valid cards.
 */
export async function onAllocationCompleted(
  event: EventEnvelope,
  tx: Tx,
  deps: { queues: CardQueues; cache: StatusCache; config: AdmitCardConfig },
): Promise<() => Promise<void>> {
  if (event.version !== 1) throw new Error(`unsupported AllocationCompleted version ${event.version}`);
  const { runId } = event.payload as AllocationCompletedV1;
  const at = now();
  const run = await tx.allocationRun.findUnique({ where: { id: runId }, select: { kind: true } });
  const urgent = run?.kind === 'CANCELLATION';
  const batchId = `run-${runId}`;
  const chunkSize = deps.config.chunkSize;

  const withdrawn = await tx.$queryRaw<AdmitCard[]>`
    UPDATE admit_cards c
       SET status = 'WITHDRAWN', ended_at = ${at}, end_reason = ${`no seat in allocation run ${runId}`}
      FROM (SELECT applicant_id FROM admit_cards WHERE status IN ('PENDING', 'GENERATED')
            EXCEPT
            SELECT applicant_id FROM seat_allocations WHERE run_id = ${runId}::uuid) gone
     WHERE c.applicant_id = gone.applicant_id AND c.status IN ('PENDING', 'GENERATED')
    RETURNING c.id, c.applicant_id AS "applicantId", c.version, c.status::text AS status, c.batch_id AS "batchId",
              c.chunk_no AS "chunkNo", c.object_key AS "objectKey", c.end_reason AS "endReason"`;

  const superseded = await tx.$queryRaw<AdmitCard[]>`
    UPDATE admit_cards c
       SET status = 'SUPERSEDED', ended_at = ${at},
           end_reason = COALESCE((SELECT m.reason FROM seat_moves m WHERE m.run_id = ${runId}::uuid AND m.applicant_id = c.applicant_id),
                                 ${`seat changed in allocation run ${runId}`})
      FROM seat_allocations s
     WHERE s.run_id = ${runId}::uuid AND s.applicant_id = c.applicant_id AND c.status IN ('PENDING', 'GENERATED')
       AND (c.centre_id, c.shift, c.seat_number) IS DISTINCT FROM (s.centre_id, s.shift, s.seat_number)
    RETURNING c.id, c.applicant_id AS "applicantId", c.version, c.status::text AS status, c.batch_id AS "batchId",
              c.chunk_no AS "chunkNo", c.object_key AS "objectKey", c.end_reason AS "endReason"`;

  if (urgent) {
    const cards = await tx.$queryRaw<AdmitCard[]>`
      INSERT INTO admit_cards
        (id, applicant_id, run_id, version, status, batch_id, chunk_no, printed_name, centre_id, centre_name,
         district_code, shift, seat_number, scribe, photo_key, created_at)
      SELECT gen_random_uuid(), s.applicant_id, ${runId}::uuid, COALESCE(v.max_version, 0) + 1, 'PENDING', NULL, NULL,
             a.name, s.centre_id, ce.name, s.district_code, s.shift, s.seat_number, s.needs_scribe, a.photo_key, ${at}
        FROM seat_allocations s
        JOIN applications a ON a.id = s.applicant_id
        JOIN centres ce ON ce.id = s.centre_id
        LEFT JOIN (SELECT applicant_id, max(version) AS max_version FROM admit_cards GROUP BY applicant_id) v
          ON v.applicant_id = s.applicant_id
        LEFT JOIN (SELECT applicant_id FROM admit_cards WHERE status IN ('PENDING', 'GENERATED')) cur
          ON cur.applicant_id = s.applicant_id
       WHERE s.run_id = ${runId}::uuid AND cur.applicant_id IS NULL
      RETURNING id, applicant_id AS "applicantId", version, status::text AS status, batch_id AS "batchId",
                chunk_no AS "chunkNo", object_key AS "objectKey", end_reason AS "endReason"`;
    await writeOutboxMany(tx, withdrawnEvents(withdrawn, at));
    return async () => {
      await deps.cache.writeMany([...withdrawn, ...superseded, ...cards].map(toRecord));
      for (const card of cards) await enqueueUrgentCard(deps.queues, card.id); // the sweeper re-enqueues any missed
    };
  }

  const created = await tx.$executeRaw`
    INSERT INTO admit_cards
      (id, applicant_id, run_id, version, status, batch_id, chunk_no, printed_name, centre_id, centre_name,
       district_code, shift, seat_number, scribe, photo_key, created_at)
    SELECT gen_random_uuid(), s.applicant_id, ${runId}::uuid, COALESCE(v.max_version, 0) + 1, 'PENDING', ${batchId},
           ((row_number() OVER (ORDER BY s.applicant_id)) - 1) / ${chunkSize}::int,
           a.name, s.centre_id, ce.name, s.district_code, s.shift, s.seat_number, s.needs_scribe, a.photo_key, ${at}
      FROM seat_allocations s
      JOIN applications a ON a.id = s.applicant_id
      JOIN centres ce ON ce.id = s.centre_id
      LEFT JOIN (SELECT applicant_id, max(version) AS max_version FROM admit_cards GROUP BY applicant_id) v
        ON v.applicant_id = s.applicant_id
      LEFT JOIN (SELECT applicant_id FROM admit_cards WHERE status IN ('PENDING', 'GENERATED')) cur
        ON cur.applicant_id = s.applicant_id
     WHERE s.run_id = ${runId}::uuid AND cur.applicant_id IS NULL`;

  const chunkCount = Math.ceil(created / chunkSize);
  if (created > 0) {
    await tx.admitCardBatch.create({ data: { id: batchId, runId, total: created, chunkSize, chunkCount, createdAt: at } });
  }
  await writeOutboxMany(tx, withdrawnEvents(withdrawn, at));

  return async () => {
    // Ended cards first, so the status page never shows them as valid; then the jobs.
    await deps.cache.writeMany([...withdrawn, ...superseded].map(toRecord));
    if (chunkCount > 0) await enqueueBatch(deps.queues, batchId, chunkCount);
  };
}

function withdrawnEvents(withdrawn: AdmitCard[], at: Date) {
  return withdrawn.map((c) =>
    createEvent<AdmitCardWithdrawnV1>({
      type: EVENT_TYPES.AdmitCardWithdrawn,
      version: 1,
      producer: 'allocation',
      payload: { cardId: c.id, applicantId: c.applicantId, version: c.version, reason: c.endReason ?? 'withdrawn', withdrawnAt: at.toISOString() },
    }),
  );
}

const PNG = [0x89, 0x50, 0x4e, 0x47];
const JPEG = [0xff, 0xd8, 0xff];

/** Accept only real PNG or JPEG bytes (checked by magic number, not by the client's content type). */
export function photoType(bytes: Buffer): 'png' | 'jpg' | null {
  if (PNG.every((b, i) => bytes[i] === b)) return 'png';
  if (JPEG.every((b, i) => bytes[i] === b)) return 'jpg';
  return null;
}

/**
 * Scenario 5: a candidate replaces their photo.
 *
 * The photo is stored under a content-addressed key, then ONE transaction
 * (holding the application's row lock, so two simultaneous changes queue up):
 * updates the application, marks the current card SUPERSEDED, creates version
 * + 1 as PENDING with the new photo, and records the change. After commit the
 * new card goes on the URGENT queue, so it is rendered ahead of any bulk run.
 * Nobody else's card is touched.
 */
export async function changePhoto(
  db: Db,
  deps: { storage: Storage; queues: CardQueues; cache: StatusCache },
  applicantId: string,
  bytes: Buffer,
): Promise<{ photoKey: string; newCard: AdmitCard | null; unchanged: boolean } | null> {
  const type = photoType(bytes);
  if (!type) throw new PhotoRejected('photo must be a PNG or JPEG image');
  const photoKey = `${applicantId}/${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.${type}`;
  await deps.storage.putPhoto(photoKey, bytes, type === 'png' ? 'image/png' : 'image/jpeg');

  const result = await db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ photo_key: string }[]>`
      SELECT photo_key FROM applications WHERE id = ${applicantId}::uuid FOR UPDATE`;
    if (locked.length === 0) return null;
    if (locked[0].photo_key === photoKey) return { photoKey, newCard: null, oldCard: null, unchanged: true };

    const at = now();
    await tx.application.update({ where: { id: applicantId }, data: { photoKey } });
    const current = await tx.admitCard.findFirst({ where: { applicantId, status: { in: ['PENDING', 'GENERATED'] } } });
    let oldCard: AdmitCard | null = null;
    let newCard: AdmitCard | null = null;
    if (current) {
      oldCard = await tx.admitCard.update({
        where: { id: current.id },
        data: { status: 'SUPERSEDED', endedAt: at, endReason: 'photo updated' },
      });
      newCard = await tx.admitCard.create({
        data: {
          applicantId,
          runId: current.runId,
          version: current.version + 1,
          status: 'PENDING',
          printedName: current.printedName,
          centreId: current.centreId,
          centreName: current.centreName,
          districtCode: current.districtCode,
          shift: current.shift,
          seatNumber: current.seatNumber,
          scribe: current.scribe,
          photoKey,
          createdAt: at,
        },
      });
    }
    await tx.photoChange.create({
      data: { applicantId, oldPhotoKey: locked[0].photo_key, newPhotoKey: photoKey, oldCardId: oldCard?.id, newCardId: newCard?.id, changedAt: at },
    });
    return { photoKey, newCard, oldCard, unchanged: false };
  });
  if (!result) return null;

  if (result.oldCard) await deps.cache.write(toRecord(result.oldCard)).catch(() => undefined);
  if (result.newCard) {
    await deps.cache.write(toRecord(result.newCard)).catch(() => undefined);
    await enqueueUrgentCard(deps.queues, result.newCard.id); // the sweeper re-enqueues it if this fails
  }
  return { photoKey: result.photoKey, newCard: result.newCard, unchanged: result.unchanged };
}

export class PhotoRejected extends Error {}
