import type { Worker } from 'bullmq';
import type Redis from 'ioredis';
import { createWorker, logger, now } from '@pariksha/shared';
import { FAULT_CHUNK_DELAY_KEY } from './app';
import type { Db } from './db';
import { ingestSheet } from './ingest';
import { checkRescoreComplete, failProcess, rescoreChunk, runNormalisation, sweepProcesses } from './process';
import { enqueueIngest, SCORING_QUEUES, type IngestJob, type NormaliseJob, type RescoreJob, type ScoringQueueNames, type ScoringQueues } from './queues';
import type { SheetStorage } from './storage';

/**
 * The job consumers a scoring worker process runs (used by worker.ts, and by
 * the tests with their own queue names).
 *
 *  ingest     8 at a time; a corrupt image fails without retry (dead-letter queue)
 *  rescore    2 chunks at a time; lockDuration 30 s, so a killed worker's chunk
 *             is handed to another worker about 30 s later; after each chunk,
 *             completion is checked by counts
 *  normalise  1 at a time (also serialised by an advisory lock in the database)
 *  maintenance  sweeper every 30 s: re-enqueue sheets stuck in RECEIVED, sweep
 *             open processes
 */
export function startScoringConsumers(
  db: Db,
  redis: Redis,
  deps: { storage: SheetStorage; queues: ScoringQueues },
  names: ScoringQueueNames = SCORING_QUEUES,
): { workers: Worker[]; close: () => Promise<void> } {
  const ingest = createWorker<IngestJob>(names.ingest, redis, (job) => ingestSheet(db, deps, job.data.sheetId), { concurrency: 8 });

  const rescore = createWorker<RescoreJob>(
    names.rescore,
    redis,
    async (job) => {
      const out = await rescoreChunk(db, job.data.processId, job.data.chunkNo, {
        sweep: job.data.sweep,
        hooks: {
          // Fault injection (dev only): hold the chunk's transaction open, so a
          // worker can be killed while it is mid-chunk.
          beforeCommit: async () => {
            const ms = Number((await redis.get(FAULT_CHUNK_DELAY_KEY)) ?? 0);
            if (ms > 0) await new Promise((r) => setTimeout(r, ms));
          },
        },
      });
      await checkRescoreComplete(db, job.data.processId);
      return out;
    },
    { concurrency: 2, lockDuration: 30_000, maxStalledCount: 5 },
  );
  rescore.on('failed', (job, err) => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) void failProcess(db, job.data.processId, 'RESCORING', err.message);
  });

  const normaliseWorker = createWorker<NormaliseJob>(names.normalise, redis, (job) => runNormalisation(db, job.data.processId, deps.storage), {
    concurrency: 1,
    lockDuration: 120_000,
  });
  normaliseWorker.on('failed', (job, err) => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) void failProcess(db, job.data.processId, 'NORMALISING', err.message);
  });

  const maintenance = createWorker<object>(names.maintenance, redis, async () => {
    // Sheets stored but never ingested (process died between insert and enqueue).
    const stuck = await db.sheet.findMany({
      where: { status: 'RECEIVED', receivedAt: { lt: new Date(now().getTime() - 60_000) } },
      select: { sheetId: true },
      take: 10_000,
    });
    for (const s of stuck) await enqueueIngest(deps.queues, s.sheetId);
    const processes = await sweepProcesses(db, deps.queues);
    if (stuck.length > 0) logger.info('scoring sweep re-enqueued sheets', { sheets: stuck.length });
    return { sheets: stuck.length, ...processes };
  });

  const workers = [ingest, rescore, normaliseWorker, maintenance];
  return { workers, close: async () => void (await Promise.all(workers.map((w) => w.close()))) };
}

