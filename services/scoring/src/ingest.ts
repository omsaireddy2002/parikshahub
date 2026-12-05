import { UnrecoverableError } from 'bullmq';
import { EVENT_TYPES, createEvent, enqueue, isWellFormedPng, logger, now, writeOutbox, type AlertRaisedV1 } from '@pariksha/shared';
import type { Db } from './db';
import { keyEntries, latestKey } from './keys';
import type { ScoringQueues } from './queues';
import { currentRosterRun, rosterShift } from './roster';
import { BLANK, OPTIONS, QUESTIONS, scoreSheet } from './rules';
import type { SheetStorage } from './storage';

/**
 * Ingest one received sheet (scoring.ingest job). Safe to repeat: only a
 * RECEIVED sheet is processed, and the status change is conditional.
 *
 *   image broken (truncated, garbled)      -> CORRUPT, job fails without retry (DLQ, error logged)
 *   machine could not read it / not on roster / malformed responses
 *                                          -> REVIEW, queued for a person, never scored automatically
 *   otherwise                              -> SCORABLE, and scored at once against the shift's
 *                                             latest key if one exists (otherwise the key's
 *                                             re-scoring process will score it)
 *
 * Scoring never waits for REVIEW sheets: they are excluded until a person
 * resolves them (decision DR17).
 */
export async function ingestSheet(db: Db, deps: { storage: SheetStorage; queues: ScoringQueues }, sheetId: string): Promise<string> {
  const sheet = await db.sheet.findUnique({ where: { sheetId } });
  if (!sheet || sheet.status !== 'RECEIVED') return 'skipped';

  const image = await deps.storage.get(sheet.imageKey);
  if (!isWellFormedPng(image)) {
    // Park the sheet and tell someone, in one transaction: the alert exists if and only if the sheet is parked.
    await db.$transaction(async (tx) => {
      const { count } = await tx.sheet.updateMany({ where: { sheetId, status: 'RECEIVED' }, data: { status: 'CORRUPT', reviewReason: 'image is not a valid PNG', ingestedAt: now() } });
      if (count === 0) return;
      const alert: AlertRaisedV1 = {
        alertType: 'CORRUPT_SHEET',
        severity: 'error',
        audience: 'SCANNING_OPERATOR',
        message: `Sheet ${sheetId} from ${sheet.firstHubId} (batch ${sheet.firstBatchId}) has a corrupt image: rescan and upload it again.`,
        details: { sheetId, hubId: sheet.firstHubId, batchId: sheet.firstBatchId, imageKey: sheet.imageKey },
        raisedAt: now().toISOString(),
      };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.AlertRaised, version: 1, producer: 'scoring', payload: alert }));
    });
    logger.error('corrupt answer sheet image: parked, needs a rescan', { sheetId, hubId: sheet.firstHubId, batchId: sheet.firstBatchId });
    // UnrecoverableError: no retries; the job goes to the dead-letter queue. Nothing else waits on it.
    throw new UnrecoverableError(`sheet ${sheetId}: corrupt image`);
  }

  const omr = sheet.omr as { applicantId?: unknown; responses?: unknown; readable?: unknown };
  const roster = await currentRosterRun(db);
  let review: string | null = null;
  let shift: number | null = null;
  const applicantId = typeof omr.applicantId === 'string' && /^[0-9a-f-]{36}$/i.test(omr.applicantId) ? omr.applicantId : null;
  const responses = typeof omr.responses === 'string' ? omr.responses : null;

  if (omr.readable !== true) review = 'machine could not read the sheet';
  else if (!applicantId) review = 'no valid application id on the sheet';
  else if (!responses || responses.length !== QUESTIONS || ![...responses].every((c) => c === BLANK || (OPTIONS as readonly string[]).includes(c))) {
    review = 'responses malformed';
  } else if (!roster) review = 'no roster yet';
  else {
    shift = await rosterShift(db, roster.runId, applicantId);
    if (shift === null) review = 'candidate not on the roster';
  }

  if (review) {
    const { count } = await db.sheet.updateMany({
      where: { sheetId, status: 'RECEIVED' },
      data: { status: 'REVIEW', reviewReason: review, applicantId, ingestedAt: now() },
    });
    if (count === 1) await enqueue(deps.queues.review, 'review', { sheetId, reason: review }, { jobId: `review-${sheetId}` });
    return 'review';
  }

  const key = await latestKey(db, shift!);
  return db.$transaction(async (tx) => {
    const { count } = await tx.sheet.updateMany({
      where: { sheetId, status: 'RECEIVED' },
      data: { status: 'SCORABLE', applicantId, shift, responses, ingestedAt: now() },
    });
    if (count === 0) return 'skipped';
    if (!key) return 'scorable'; // no key for the shift yet: its first key's process will score it
    const s = scoreSheet(responses!, keyEntries(key));
    await tx.$executeRaw`
      INSERT INTO scores (sheet_id, key_version_id, applicant_id, shift, image_key, quarters, correct, wrong, blank, scored_at)
      VALUES (${sheetId}, ${key.id}::uuid, ${applicantId}::uuid, ${shift}, ${sheet.imageKey}, ${s.quarters}, ${s.correct}, ${s.wrong}, ${s.blank}, ${now()})
      ON CONFLICT (sheet_id, key_version_id) DO NOTHING`;
    return 'scored';
  });
}
