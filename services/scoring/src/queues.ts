import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { createQueue, enqueue, PRIORITY, type TracedJobData } from '@pariksha/shared';

/**
 * Scoring's work queues (all drained by the scoring worker):
 *   scoring.ingest      one job per newly received sheet          jobId "ingest-{sheetId}"
 *   scoring.rescore     one job per chunk of a re-scoring process  jobId "rescore-{processId}-{chunkNo}"
 *   scoring.normalise   recompute normalisation                    jobId "normalise-{processId}"
 *   scoring.review      sheets that need a person (Scenario 8 will add the review UI)
 * Deterministic job ids: enqueueing the same work twice adds one job.
 */
export const SCORING_QUEUES = {
  ingest: 'scoring.ingest',
  rescore: 'scoring.rescore',
  normalise: 'scoring.normalise',
  review: 'scoring.review',
  maintenance: 'scoring.maintenance',
} as const;
export type ScoringQueueNames = typeof SCORING_QUEUES;

export interface IngestJob {
  sheetId: string;
}
export interface RescoreJob {
  processId: string;
  chunkNo: number;
  /** Sweep jobs score every missing sheet of the shift, whatever its bucket. */
  sweep?: boolean;
}
export interface NormaliseJob {
  processId: string;
}
export interface ReviewJob {
  sheetId: string;
  reason: string;
}

export interface ScoringQueues {
  ingest: Queue<TracedJobData<IngestJob>>;
  rescore: Queue<TracedJobData<RescoreJob>>;
  normalise: Queue<TracedJobData<NormaliseJob>>;
  review: Queue<TracedJobData<ReviewJob>>;
}

export function createScoringQueues(redis: Redis, names: Omit<ScoringQueueNames, 'maintenance'> = SCORING_QUEUES): ScoringQueues {
  return {
    ingest: createQueue<IngestJob>(names.ingest, redis),
    rescore: createQueue<RescoreJob>(names.rescore, redis),
    normalise: createQueue<NormaliseJob>(names.normalise, redis),
    review: createQueue<ReviewJob>(names.review, redis),
  };
}

export async function closeQueues(q: ScoringQueues): Promise<void> {
  await Promise.all([q.ingest.close(), q.rescore.close(), q.normalise.close(), q.review.close()]);
}

export const enqueueIngest = (q: ScoringQueues, sheetId: string) =>
  enqueue(q.ingest, 'ingest', { sheetId }, { jobId: `ingest-${sheetId}`, priority: PRIORITY.NORMAL });

/** Re-scoring splits the 1,024 buckets into this many chunks. */
export const RESCORE_CHUNKS = 64;

export async function enqueueRescoreChunks(q: ScoringQueues, processId: string, chunkCount = RESCORE_CHUNKS): Promise<void> {
  for (let chunkNo = 0; chunkNo < chunkCount; chunkNo++) {
    await enqueue(q.rescore, 'rescore', { processId, chunkNo }, { jobId: `rescore-${processId}-${chunkNo}`, priority: PRIORITY.BULK });
  }
}

export const enqueueNormalise = (q: ScoringQueues, processId: string) =>
  enqueue(q.normalise, 'normalise', { processId }, { jobId: `normalise-${processId}` });
