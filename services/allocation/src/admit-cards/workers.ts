import type { Worker } from 'bullmq';
import type Redis from 'ioredis';
import { createWorker } from '@pariksha/shared';
import { generateCard, processChunk, type GenerateDeps } from './generate';
import { ADMIT_CARD_QUEUES, type CardJob, type ChunkJob } from './queues';

/**
 * The two consumers every admit-card worker process runs (used by
 * admit-card-worker.ts, and by the tests with their own queue names).
 *
 *  bulk:   `concurrency` chunk jobs at once, each rendering `cardParallelism` cards at a time.
 *          lockDuration 30 s: if the process dies, its chunk is re-queued about 30 s later.
 *  urgent: one reserved slot, so a single regenerated card never waits for a bulk chunk.
 */
export function startCardConsumers(
  deps: GenerateDeps,
  redis: Redis,
  opts: { concurrency?: number; cardParallelism?: number; names?: { bulk: string; urgent: string } } = {},
): { bulk: Worker; urgent: Worker; close: () => Promise<void> } {
  const names = opts.names ?? ADMIT_CARD_QUEUES;
  const bulk = createWorker<ChunkJob>(
    names.bulk,
    redis,
    (job) => processChunk(deps, job.data.batchId, job.data.chunkNo, { parallel: opts.cardParallelism ?? 4 }),
    { concurrency: opts.concurrency ?? 2, lockDuration: 30_000, maxStalledCount: 5 },
  );
  const urgent = createWorker<CardJob>(names.urgent, redis, (job) => generateCard(deps, job.data.cardId), { concurrency: 1 });
  return {
    bulk,
    urgent,
    close: async () => {
      await Promise.all([bulk.close(), urgent.close()]);
    },
  };
}
