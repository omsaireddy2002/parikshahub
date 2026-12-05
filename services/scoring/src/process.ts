import {
  EVENT_TYPES,
  createEvent,
  logger,
  now,
  writeOutbox,
  type EventEnvelope,
  type KeyRevisedV1,
  type NormalisationCompletedV1,
  type ShiftRescoredV1,
} from '@pariksha/shared';
import type { AnswerKeyVersion, RescoreProcess } from '../generated/prisma';
import type { Db, Tx } from './db';
import { keyEntries, latestKey } from './keys';
import { normalise } from './normalise';
import { RESCORE_CHUNKS, enqueueNormalise, enqueueRescoreChunks, type ScoringQueues } from './queues';
import { scoreSheet } from './rules';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { SNAPSHOTS_BUCKET, sha256Hex, type SheetStorage } from './storage';

/**
 * The re-scoring process manager (Scenarios 10 and 11).
 *
 * Each published key version starts one process, with an explicit state:
 *
 *   KeyRevised ──> RESCORING ──(every scorable sheet of the shift scored
 *                     │          against this key: counted, not timed)──> ShiftRescored
 *                     │                                                        │
 *                     │          NORMALISING <──────────────────────────────────┘
 *                     │             │ (waits until EVERY shift is fully scored
 *                     │             │  against its own latest key)
 *                     │             └──> new NormalisationVersion ──> DONE + NormalisationCompleted
 *                     └── a step keeps failing ──> FAILED (failed_step, failure_reason)
 *
 * Steps hand over through events (outbox, same transaction as the state
 * change); the bulk work runs as queue jobs. Every transition is a
 * conditional UPDATE on the current state, so a duplicate event or a retried
 * job cannot move a process twice.
 */

const BUCKETS = 1024;

/** KeyRevised consumer: start the process and (after commit) queue its chunks. */
export async function onKeyRevised(event: EventEnvelope, tx: Tx, queues: ScoringQueues) {
  if (event.version !== 1) throw new Error(`unsupported KeyRevised version ${event.version}`);
  const p = event.payload as KeyRevisedV1;
  const expected = await tx.sheet.count({ where: { shift: p.shift, status: 'SCORABLE' } });
  const process = await tx.rescoreProcess.create({
    data: { keyVersionId: p.keyVersionId, shift: p.shift, status: 'RESCORING', chunkCount: RESCORE_CHUNKS, expectedAtStart: expected, startedAt: now() },
  });
  // An older process for the same shift that has not finished is now pointless.
  await tx.rescoreProcess.updateMany({
    where: { shift: p.shift, status: { in: ['RESCORING', 'NORMALISING'] }, id: { not: process.id } },
    data: { status: 'SUPERSEDED', finishedAt: now() },
  });
  return async () => enqueueRescoreChunks(queues, process.id, process.chunkCount);
}

export interface ChunkHooks {
  /** Test/fault hook: called after scoring, before commit (a throw here = a crash mid-chunk). */
  beforeCommit?: () => Promise<void>;
}

/**
 * One chunk: score every SCORABLE sheet of the shift in this chunk's buckets
 * that has no score for the process's key yet. One transaction for the whole
 * chunk, and ON CONFLICT DO NOTHING on (sheet, key): a crash rolls the chunk
 * back completely, a retry or a duplicate job writes nothing twice.
 */
export async function rescoreChunk(db: Db, processId: string, chunkNo: number, opts: { sweep?: boolean; hooks?: ChunkHooks } = {}) {
  const proc = await db.rescoreProcess.findUnique({ where: { id: processId } });
  if (!proc || proc.status !== 'RESCORING') return { scored: 0, skipped: true };
  const key = await db.answerKeyVersion.findUniqueOrThrow({ where: { id: proc.keyVersionId } });
  const per = BUCKETS / proc.chunkCount;
  const [lo, hi] = opts.sweep ? [0, BUCKETS - 1] : [chunkNo * per, (chunkNo + 1) * per - 1];

  return db.$transaction(
    async (tx) => {
      const sheets = await tx.$queryRaw<{ sheet_id: string; applicant_id: string; image_key: string; responses: string }[]>`
        SELECT s.sheet_id, s.applicant_id::text, s.image_key, s.responses
          FROM sheets s
         WHERE s.shift = ${proc.shift} AND s.status = 'SCORABLE' AND s.bucket BETWEEN ${lo} AND ${hi}
           AND NOT EXISTS (SELECT 1 FROM scores x WHERE x.sheet_id = s.sheet_id AND x.key_version_id = ${key.id}::uuid)`;
      const entries = keyEntries(key);
      const at = now();
      for (let i = 0; i < sheets.length; i += 5000) {
        const part = sheets.slice(i, i + 5000).map((s) => ({ ...s, score: scoreSheet(s.responses, entries) }));
        await tx.$executeRaw`
          INSERT INTO scores (sheet_id, key_version_id, applicant_id, shift, image_key, quarters, correct, wrong, blank, scored_at)
          SELECT sid, ${key.id}::uuid, aid, ${proc.shift}, img, q, c, w, b, ${at}
            FROM unnest(${part.map((p) => p.sheet_id)}::text[], ${part.map((p) => p.applicant_id)}::uuid[], ${part.map((p) => p.image_key)}::text[],
                        ${part.map((p) => p.score.quarters)}::int[], ${part.map((p) => p.score.correct)}::int[],
                        ${part.map((p) => p.score.wrong)}::int[], ${part.map((p) => p.score.blank)}::int[]) AS t(sid, aid, img, q, c, w, b)
          ON CONFLICT (sheet_id, key_version_id) DO NOTHING`;
      }
      await opts.hooks?.beforeCommit?.();
      return { scored: sheets.length, skipped: false };
    },
    { timeout: 120_000 },
  );
}

/** Scorable sheets of the shift vs those scored against this key. */
export async function rescoreCounts(db: Db | Tx, proc: Pick<RescoreProcess, 'shift' | 'keyVersionId'>) {
  const [expected, scored] = await Promise.all([
    db.sheet.count({ where: { shift: proc.shift, status: 'SCORABLE' } }),
    db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM scores x JOIN sheets s ON s.sheet_id = x.sheet_id
       WHERE x.key_version_id = ${proc.keyVersionId}::uuid AND s.status = 'SCORABLE'`.then((r) => r[0].n),
  ]);
  return { expected, scored };
}

/**
 * Called after every chunk (and by the sweeper). Completion is decided by
 * COUNTS, not timers: when every scorable sheet of the shift has a score for
 * this key, move RESCORING -> NORMALISING and announce ShiftRescored.
 */
export async function checkRescoreComplete(db: Db, processId: string): Promise<boolean> {
  const proc = await db.rescoreProcess.findUnique({ where: { id: processId } });
  if (!proc || proc.status !== 'RESCORING') return false;
  const { expected, scored } = await rescoreCounts(db, proc);
  if (scored < expected) return false;
  return db.$transaction(async (tx) => {
    const { count } = await tx.rescoreProcess.updateMany({
      where: { id: processId, status: 'RESCORING' },
      data: { status: 'NORMALISING', rescoredAt: now() },
    });
    if (count === 0) return false;
    const payload: ShiftRescoredV1 = { processId, keyVersionId: proc.keyVersionId, shift: proc.shift, sheetsScored: scored };
    await writeOutbox(tx, createEvent({ type: EVENT_TYPES.ShiftRescored, version: 1, producer: 'scoring', payload }));
    logger.info('shift re-scored', { processId, shift: proc.shift, sheets: scored });
    return true;
  });
}

/** ShiftRescored consumer: queue the normalisation step (after commit). */
export async function onShiftRescored(event: EventEnvelope, _tx: Tx, queues: ScoringQueues) {
  const p = event.payload as ShiftRescoredV1;
  return async () => enqueueNormalise(queues, p.processId);
}

/**
 * Normalisation step. Runs only when EVERY shift that has scorable sheets is
 * fully scored against its own latest key; otherwise the process stays
 * NORMALISING and the last shift to finish triggers it. One normalisation at
 * a time (advisory lock). On success every NORMALISING process whose key is
 * still the latest for its shift becomes DONE with the new version.
 */
export async function runNormalisation(db: Db, processId: string, storage: SheetStorage): Promise<'done' | 'waiting' | 'skipped'> {
  const proc = await db.rescoreProcess.findUnique({ where: { id: processId } });
  if (!proc || proc.status !== 'NORMALISING') return 'skipped';

  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:normalisation'))`;
      // Re-check under the lock: another worker's normalisation may have just
      // finished this process while we waited (without this, two jobs racing
      // produced two identical versions).
      const current = await tx.rescoreProcess.findUnique({ where: { id: processId }, select: { status: true } });
      if (current?.status !== 'NORMALISING') return 'skipped' as const;
      const shifts = (await tx.$queryRaw<{ shift: number }[]>`SELECT DISTINCT shift FROM sheets WHERE status = 'SCORABLE' AND shift IS NOT NULL ORDER BY shift`).map((r) => r.shift);
      const keys = new Map<number, AnswerKeyVersion>();
      for (const shift of shifts) {
        const key = await latestKey(tx, shift);
        if (!key) return 'waiting' as const; // a shift with sheets but no key yet
        const { expected, scored } = await rescoreCounts(tx, { shift, keyVersionId: key.id });
        if (scored < expected) return 'waiting' as const; // that shift's own process will trigger us again
        keys.set(shift, key);
      }

      // WHO counts (confirmed by Algohire, 5 Dec 2026: "candidates who appeared and were
      // scored"): only SCORABLE sheets scored against the shift's current key. Excluded:
      // absent candidates (no sheet), REVIEW (unreadable, not on roster, malformed),
      // CORRUPT, sheets not yet ingested, and any sheet with an open barcode conflict
      // (two different contents for one sheet id: which one is genuine is undecided).
      const marks = await tx.$queryRaw<{ id: bigint; sheet_id: string; applicant_id: string; shift: number; quarters: number; wrong: number }[]>`
        SELECT x.id, x.sheet_id, x.applicant_id::text, x.shift, x.quarters, x.wrong
          FROM scores x JOIN sheets s ON s.sheet_id = x.sheet_id
         WHERE s.status = 'SCORABLE' AND x.key_version_id = ANY(${[...keys.values()].map((k) => k.id)}::uuid[])
           AND NOT EXISTS (SELECT 1 FROM sheet_conflicts c WHERE c.sheet_id = s.sheet_id)`;
      const result = normalise(marks.map((m) => ({ applicantId: m.applicant_id, shift: m.shift, quarters: m.quarters })));
      const reviewPending = await tx.sheet.count({ where: { status: { in: ['REVIEW', 'RECEIVED'] } } });
      const last = await tx.normalisationVersion.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
      const keyVersionIds = Object.fromEntries([...keys.entries()].map(([s, k]) => [String(s), k.id]));
      // The marks travel to results as a snapshot file in object storage, written
      // BEFORE this transaction commits: if the commit fails the file is an
      // unreferenced orphan; the event never points at a file that does not exist.
      const versionId = randomUUID();
      const versionNo = (last?.version ?? 0) + 1;
      const byApplicantForSnapshot = new Map(marks.map((m) => [m.applicant_id, m]));
      const snapshot = gzipSync(
        result.marks
          .map((m) => {
            const src = byApplicantForSnapshot.get(m.applicantId)!;
            return JSON.stringify({ applicantId: m.applicantId, shift: m.shift, rawQuarters: m.quarters, normalisedHundredths: m.normalisedHundredths, wrong: src.wrong, sheetId: src.sheet_id });
          })
          .join('\n') + '\n',
      );
      const snapshotKey = `v${versionNo}-${versionId}.ndjson.gz`;
      await storage.putSnapshot(snapshotKey, snapshot);

      const version = await tx.normalisationVersion.create({
        data: {
          id: versionId,
          version: versionNo,
          keyVersionIds,
          shiftStats: result.shiftStats as unknown as object,
          overallN: result.overall.n,
          overallMean: result.overall.mean,
          overallSd: result.overall.sd,
          reviewPending,
          createdAt: now(),
        },
      });

      const byApplicant = new Map(marks.map((m) => [m.applicant_id, m]));
      for (let i = 0; i < result.marks.length; i += 10_000) {
        const part = result.marks.slice(i, i + 10_000);
        await tx.$executeRaw`
          INSERT INTO normalised_marks (normalisation_version_id, applicant_id, sheet_id, score_id, shift, raw_quarters, normalised_hundredths)
          SELECT ${version.id}::uuid, a, sid, scid, sh, q, nh
            FROM unnest(${part.map((m) => m.applicantId)}::uuid[], ${part.map((m) => byApplicant.get(m.applicantId)!.sheet_id)}::text[],
                        ${part.map((m) => byApplicant.get(m.applicantId)!.id)}::bigint[], ${part.map((m) => m.shift)}::int[],
                        ${part.map((m) => m.quarters)}::int[], ${part.map((m) => m.normalisedHundredths)}::int[]) AS t(a, sid, scid, sh, q, nh)`;
      }

      const latestIds = [...keys.values()].map((k) => k.id);
      await tx.rescoreProcess.updateMany({
        where: { status: 'NORMALISING', keyVersionId: { in: latestIds } },
        data: { status: 'DONE', normalisationVersionId: version.id, finishedAt: now() },
      });
      const payload: NormalisationCompletedV1 = {
        normalisationVersionId: version.id,
        version: version.version,
        keyVersionIds,
        candidates: result.marks.length,
        snapshotBucket: SNAPSHOTS_BUCKET,
        snapshotKey,
        snapshotSha256: sha256Hex(snapshot),
        completedAt: version.createdAt.toISOString(),
      };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.NormalisationCompleted, version: 1, producer: 'scoring', payload }));
      logger.info('normalisation computed', { version: version.version, candidates: result.marks.length, keyVersionIds });
      return 'done' as const;
    },
    { timeout: 10 * 60_000, maxWait: 60_000 },
  );
}

/** A step has used up its retries: record where and why the process stopped. */
export async function failProcess(db: Db, processId: string, step: string, reason: string): Promise<void> {
  await db.rescoreProcess.updateMany({
    where: { id: processId, status: { in: ['RESCORING', 'NORMALISING'] } },
    data: { status: 'FAILED', failedStep: step, failureReason: reason.slice(0, 500), finishedAt: now() },
  });
  logger.error('re-scoring process failed', { processId, step, reason });
}

/**
 * Safety net (every 30 s, one worker): for processes still RESCORING, score
 * any sheet that arrived after its chunk ran (a sweep job), and re-check
 * completion; for processes stuck NORMALISING, queue normalisation again.
 */
export async function sweepProcesses(db: Db, queues: ScoringQueues) {
  const open = await db.rescoreProcess.findMany({ where: { status: { in: ['RESCORING', 'NORMALISING'] } } });
  // Chunk jobs still queued or running, per process. A sweep is only for
  // stragglers AFTER the chunks are done: sweeping earlier would race the
  // chunks and do the whole shift in one big transaction (seen in Scenario 11).
  const busy = new Set(
    (await queues.rescore.getJobs(['waiting', 'active', 'delayed', 'prioritized', 'paused']))
      .filter((j) => j && !j.data.sweep)
      .map((j) => j.data.processId),
  );
  for (const p of open) {
    if (p.status === 'RESCORING') {
      if (await checkRescoreComplete(db, p.id)) continue;
      if (busy.has(p.id)) continue;
      const bucket = Math.floor(Date.now() / 60_000); // at most one sweep job per process per minute
      await queues.rescore.add('rescore', { processId: p.id, chunkNo: -1, sweep: true, traceId: `sweep-${p.id}` }, { jobId: `rescore-${p.id}-sweep-${bucket}` });
    } else {
      await queues.normalise.add('normalise', { processId: p.id, traceId: `sweep-${p.id}` }, { jobId: `normalise-${p.id}-sweep-${Math.floor(Date.now() / 60_000)}` });
    }
  }
  return { open: open.length };
}
