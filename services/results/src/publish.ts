import { gunzipSync, gzipSync } from 'node:zlib';
import type Redis from 'ioredis';
import { EVENT_TYPES, createEvent, enqueue, logger, now, writeOutbox, type ResultPublishedV1, type TracedJobData } from '@pariksha/shared';
import type { Queue } from 'bullmq';
import type { Db } from './db';
import { rankCandidates, rowsSha256, type MeritInput } from './merit';
import { syncReadModel } from './read-model';
import type { ScoringClient } from './scoring-client';
import type { ResultsStorage } from './storage';

/**
 * Publishing results (invariants 6 and 7).
 *
 *  schedule  -> refused unless scoring says the normalisation version is ready
 *               (every key FINAL, no review sheets, every sheet covered) and its
 *               marks are imported; creates the publication and revision 1
 *  build     -> (a job, right away, well before the minute) ranks every
 *               candidate, stores the rows, archives them to object storage,
 *               loads them into Redis and writes the pointer with the minute
 *  minute    -> nothing has to run: lookups compare the clock with the minute
 *  switch    -> afterwards the worker records LIVE and announces ResultPublished
 *
 * A correction is a new revision with a reason; earlier revisions and their
 * rows are never changed (rows are protected by a database trigger).
 */

export interface BuildJob {
  revisionId: string;
}

export class PublishRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

async function checkReady(db: Db, scoring: ScoringClient, normalisationVersionId: string) {
  const snap = await db.normalisationSnapshot.findUnique({ where: { normalisationVersionId } });
  if (!snap) throw new PublishRefused('results has not received this normalisation version from scoring', 409);
  if (snap.status !== 'IMPORTED') throw new PublishRefused(`this normalisation version's marks are ${snap.status}, not imported yet`, 409);
  let readiness;
  try {
    readiness = await scoring.readiness(normalisationVersionId);
  } catch (err) {
    throw new PublishRefused('cannot confirm readiness: scoring is unavailable', 503, (err as Error).message);
  }
  if (!readiness) throw new PublishRefused('scoring does not know this normalisation version', 409);
  if (!readiness.ready) throw new PublishRefused('not ready to publish', 409, { blockers: readiness.blockers });
  return readiness;
}

export async function schedulePublication(
  db: Db,
  deps: { scoring: ScoringClient; buildQueue: Queue<TracedJobData<BuildJob>> },
  input: { normalisationVersionId?: string; announcedAt?: string },
) {
  const announced = new Date(String(input.announcedAt ?? ''));
  if (Number.isNaN(announced.getTime())) throw new PublishRefused('announcedAt must be an ISO timestamp', 400);
  if (announced.getUTCSeconds() !== 0 || announced.getUTCMilliseconds() !== 0) throw new PublishRefused('announcedAt must be an exact minute (seconds = 0)', 400);
  if (announced.getTime() <= now().getTime()) throw new PublishRefused('announcedAt must be in the future', 400);
  const nv = String(input.normalisationVersionId ?? '');
  if (await db.publication.findUnique({ where: { exam: 'EXAM' } })) throw new PublishRefused('results are already scheduled; publish a revision instead', 409);
  const readiness = await checkReady(db, deps.scoring, nv);

  const revision = await db.$transaction(async (tx) => {
    const pub = await tx.publication.create({ data: { announcedAt: announced, createdAt: now() } });
    return tx.resultRevision.create({
      data: {
        publicationId: pub.id,
        revisionNo: 1,
        normalisationVersionId: nv,
        reason: 'initial publication',
        liveFrom: announced,
        status: 'BUILDING',
        readiness: readiness as object,
        createdAt: now(),
      },
    });
  });
  await enqueue(deps.buildQueue, 'build', { revisionId: revision.id }, { jobId: `build-${revision.id}` });
  return revision;
}

export async function createRevision(
  db: Db,
  deps: { scoring: ScoringClient; buildQueue: Queue<TracedJobData<BuildJob>> },
  input: { normalisationVersionId?: string; reason?: string; liveFrom?: string },
) {
  const pub = await db.publication.findUnique({ where: { exam: 'EXAM' } });
  if (!pub) throw new PublishRefused('nothing is published yet; schedule the publication first', 409);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new PublishRefused('a revision needs a reason (at least 5 characters)', 400);
  const liveFrom = input.liveFrom ? new Date(input.liveFrom) : now();
  if (Number.isNaN(liveFrom.getTime())) throw new PublishRefused('liveFrom must be an ISO timestamp', 400);
  if (await db.resultRevision.findFirst({ where: { status: 'BUILDING' } })) throw new PublishRefused('another revision is still being built', 409);
  const nv = String(input.normalisationVersionId ?? '');
  const readiness = await checkReady(db, deps.scoring, nv);

  const last = await db.resultRevision.findFirstOrThrow({ where: { publicationId: pub.id }, orderBy: { revisionNo: 'desc' } });
  if (liveFrom.getTime() < last.liveFrom.getTime()) throw new PublishRefused('a revision cannot go live before the previous one', 400);
  const revision = await db.resultRevision.create({
    data: {
      publicationId: pub.id,
      revisionNo: last.revisionNo + 1,
      normalisationVersionId: nv,
      reason,
      liveFrom,
      status: 'BUILDING',
      readiness: readiness as object,
      createdAt: now(),
    },
  });
  await enqueue(deps.buildQueue, 'build', { revisionId: revision.id }, { jobId: `build-${revision.id}` });
  return revision;
}

/**
 * Build a revision: rank, store rows, archive, then load the read model and
 * write the pointer. Safe to retry: rows are inserted in one transaction
 * together with the BUILT status, so a crash leaves nothing half-built.
 */
export async function buildRevision(db: Db, redis: Redis, storage: ResultsStorage, revisionId: string): Promise<'built' | 'failed' | 'skipped'> {
  const rev = await db.resultRevision.findUnique({ where: { id: revisionId } });
  if (!rev) return 'skipped';
  if (rev.status !== 'BUILDING') {
    await syncReadModel(db, redis); // e.g. a retry after a crash between commit and Redis
    return 'skipped';
  }

  const marks = await db.$queryRaw<(MeritInput & { missing: boolean })[]>`
    SELECT m.applicant_id::text AS "applicantId", c.roll_number AS "rollNumber", c.name,
           to_char(c.date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth", m.shift, m.raw_quarters AS "rawQuarters",
           m.normalised_hundredths AS "normalisedHundredths", m.wrong, (c.applicant_id IS NULL) AS missing
      FROM snapshot_marks m LEFT JOIN candidates c ON c.applicant_id = m.applicant_id
     WHERE m.normalisation_version_id = ${rev.normalisationVersionId}::uuid`;
  const missing = marks.filter((m) => m.missing);
  if (missing.length > 0 || marks.length === 0) {
    const error = marks.length === 0 ? 'no marks for this normalisation version' : `${missing.length} candidate(s) have marks but no registration details`;
    await db.resultRevision.update({ where: { id: revisionId }, data: { status: 'FAILED', error } });
    logger.error('result revision could not be built', { revisionId, error, sample: missing.slice(0, 5).map((m) => m.applicantId) });
    return 'failed';
  }

  const rows = rankCandidates(marks.map(({ missing: _m, ...m }) => m));
  const sha = rowsSha256(rows);
  const archiveKey = `revisions/${rev.publicationId}/rev-${rev.revisionNo}-${rev.id}.ndjson.gz`;
  await storage.putArchive(archiveKey, gzipSync(rows.map((r) => JSON.stringify(r)).join('\n') + '\n'));

  await db.$transaction(
    async (tx) => {
      for (let i = 0; i < rows.length; i += 10_000) {
        const r = rows.slice(i, i + 10_000);
        await tx.$executeRaw`
          INSERT INTO result_rows (revision_id, applicant_id, roll_number, name, date_of_birth, shift, raw_quarters, normalised_hundredths, wrong, rank)
          SELECT ${revisionId}::uuid, a, roll, nm, dob::date, s, q, h, w, k
            FROM unnest(${r.map((x) => x.applicantId)}::uuid[], ${r.map((x) => x.rollNumber)}::text[], ${r.map((x) => x.name)}::text[],
                        ${r.map((x) => x.dateOfBirth)}::text[], ${r.map((x) => x.shift)}::int[], ${r.map((x) => x.rawQuarters)}::int[],
                        ${r.map((x) => x.normalisedHundredths)}::int[], ${r.map((x) => x.wrong)}::int[], ${r.map((x) => x.rank)}::int[])
                 AS t(a, roll, nm, dob, s, q, h, w, k)`;
      }
      await tx.resultRevision.update({
        where: { id: revisionId },
        data: { status: 'BUILT', rowCount: rows.length, rowsSha256: sha, archiveKey, builtAt: now() },
      });
    },
    { timeout: 10 * 60_000 },
  );
  // Load the hash, then write the pointer (with the announced minute in it).
  await syncReadModel(db, redis);
  logger.info('result revision built', { revisionId, revisionNo: rev.revisionNo, rows: rows.length, liveFrom: rev.liveFrom });
  return 'built';
}

/**
 * Record revisions whose minute has passed as LIVE (the previous one as
 * SUPERSEDED) and announce ResultPublished. Lookups do NOT wait for this: the
 * pointer and the clock already made the revision visible at its minute.
 * Conditional updates make it safe in several workers at once.
 */
export async function recordDueRevisions(db: Db): Promise<number> {
  const due = await db.resultRevision.findMany({ where: { status: 'BUILT', liveFrom: { lte: now() } }, orderBy: { revisionNo: 'asc' } });
  for (const rev of due) {
    await db.$transaction(async (tx) => {
      const { count } = await tx.resultRevision.updateMany({ where: { id: rev.id, status: 'BUILT' }, data: { status: 'LIVE', wentLiveAt: now() } });
      if (count === 0) return;
      await tx.resultRevision.updateMany({ where: { publicationId: rev.publicationId, status: 'LIVE', revisionNo: { lt: rev.revisionNo } }, data: { status: 'SUPERSEDED' } });
      const payload: ResultPublishedV1 = {
        publicationId: rev.publicationId,
        revisionId: rev.id,
        revisionNo: rev.revisionNo,
        normalisationVersionId: rev.normalisationVersionId,
        liveFrom: rev.liveFrom.toISOString(),
        reason: rev.reason,
        candidates: rev.rowCount ?? 0,
        archiveBucket: 'results-archive',
        archiveKey: rev.archiveKey ?? '',
        rowsSha256: rev.rowsSha256 ?? '',
      };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.ResultPublished, version: 1, producer: 'results', payload }));
      logger.info('result revision live', { revisionNo: rev.revisionNo, liveFrom: rev.liveFrom });
    });
  }
  return due.length;
}

/** Scenario 18 groundwork: put a revision's rows back from its archive if they are gone. */
export async function restoreRevisionRows(db: Db, storage: ResultsStorage, revisionId: string) {
  const rev = await db.resultRevision.findUniqueOrThrow({ where: { id: revisionId } });
  if (!rev.archiveKey || !rev.rowsSha256) throw new Error('revision has no archive');
  const bytes = await storage.get('results-archive', rev.archiveKey);
  const rows = gunzipSync(bytes).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  if (rowsSha256(rows) !== rev.rowsSha256) throw new Error('archive does not match the revision checksum');
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 10_000) {
    const r = rows.slice(i, i + 10_000) as ReturnType<typeof rankCandidates>;
    inserted += await db.$executeRaw`
      INSERT INTO result_rows (revision_id, applicant_id, roll_number, name, date_of_birth, shift, raw_quarters, normalised_hundredths, wrong, rank)
      SELECT ${revisionId}::uuid, a, roll, nm, dob::date, s, q, h, w, k
        FROM unnest(${r.map((x) => x.applicantId)}::uuid[], ${r.map((x) => x.rollNumber)}::text[], ${r.map((x) => x.name)}::text[],
                    ${r.map((x) => x.dateOfBirth)}::text[], ${r.map((x) => x.shift)}::int[], ${r.map((x) => x.rawQuarters)}::int[],
                    ${r.map((x) => x.normalisedHundredths)}::int[], ${r.map((x) => x.wrong)}::int[], ${r.map((x) => x.rank)}::int[])
             AS t(a, roll, nm, dob, s, q, h, w, k)
      ON CONFLICT DO NOTHING`;
  }
  return { rows: rows.length, inserted };
}

