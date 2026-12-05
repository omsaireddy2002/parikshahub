import { randomUUID } from 'node:crypto';
import { createEvent, createRedis, handleEventOnce } from '@pariksha/shared';
import { PrismaClient } from '../generated/prisma';
import { generateSheet, sheetIdFor, trueKey } from '../../../simulators/src/scanning-hub/sheets';
import { createScoringQueues } from '../src/queues';
import { onSeatsAssigned } from '../src/roster';
import { SheetStorage } from '../src/storage';

/**
 * Scoring integration tests use the `scoring` schema in test_db
 * (SCORING_TEST_DATABASE_URL), real MinIO and real Redis. Queues get test-only
 * names, so the platform's own scoring workers never take these jobs.
 */
export const prisma = new PrismaClient({ datasourceUrl: process.env.SCORING_TEST_DATABASE_URL });
export const redis = createRedis();
export const storage = new SheetStorage();
export const NAMES = {
  ingest: 'test.scoring.ingest',
  rescore: 'test.scoring.rescore',
  normalise: 'test.scoring.normalise',
  review: 'test.scoring.review',
  maintenance: 'test.scoring.maintenance',
};
export const queues = createScoringQueues(redis, NAMES);
export const KEY_SEED = 2026;

export async function resetScoring(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE question_decisions, objections, normalised_marks, normalisation_versions, rescore_processes, scores, sheet_conflicts, sheets, manifest_items,
              scan_batches, answer_key_versions, roster_entries, roster_batches, roster_runs, outbox, processed_events`,
  );
  await Promise.all(Object.values(queues).map((q) => q.obliterate({ force: true })));
}

/** A roster of n candidates spread over the given shifts, delivered as a SeatsAssigned event. */
export async function seedRoster(n: number, shifts = [1, 2, 3]) {
  const runId = randomUUID();
  const entries = Array.from({ length: n }, (_, i) => ({ applicantId: randomUUID(), shift: shifts[i % shifts.length] }));
  const event = createEvent({
    type: 'SeatsAssigned',
    version: 1,
    producer: 'allocation',
    payload: { runId, runCompletedAt: new Date().toISOString(), batchNo: 0, batchCount: 1, assignments: entries.map((e) => [e.applicantId, 'C001', e.shift, 1]) },
  });
  await handleEventOnce(prisma, 'scoring:SeatsAssigned', event, (tx) => onSeatsAssigned(event, tx));
  return { runId, entries };
}

/** The simulator's sheet for a roster entry, plus the upload body. */
export function sheetFor(entry: { applicantId: string; shift: number }, opts: { unreadableRate?: number; corrupt?: boolean; altered?: boolean } = {}) {
  const g = generateSheet(
    { sheetId: sheetIdFor(entry.applicantId), applicantId: entry.applicantId, shift: entry.shift },
    { seed: 1, keySeed: KEY_SEED, unreadableRate: opts.unreadableRate ?? 0, corrupt: opts.corrupt, altered: opts.altered },
  );
  return { ...g, body: { imageBase64: g.image.toString('base64'), omr: g.omr } };
}

export function keyFor(shift: number) {
  return trueKey(shift, KEY_SEED).map((a, i) => ({ q: i + 1, accepted: [a] }));
}
