import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { createQueue, enqueue, now, PRIORITY, type TracedJobData } from '@pariksha/shared';
import type { Db } from '../db';

/**
 * Two queues, drained by the same admit-card workers:
 *
 *   admit-cards.bulk    one job per chunk of a batch, jobId "{batchId}-{chunkNo}"
 *   admit-cards.urgent  one job per single card (photo change), jobId "card-{cardId}"
 *
 * Every worker process runs a consumer on BOTH queues. The urgent consumer is
 * a reserved slot that is idle almost all the time, so an urgent card starts
 * at once instead of waiting for a bulk chunk to finish (with one queue and
 * priorities, it would wait for a free slot, i.e. up to a whole chunk).
 *
 * Job ids are deterministic, so enqueueing the same chunk or card twice adds
 * one job. (BullMQ forbids ':' in custom ids, hence '-'.)
 */

export const ADMIT_CARD_QUEUES = {
  bulk: 'admit-cards.bulk',
  urgent: 'admit-cards.urgent',
  maintenance: 'admit-cards.maintenance',
} as const;

export interface ChunkJob {
  batchId: string;
  chunkNo: number;
}
export interface CardJob {
  cardId: string;
}

export interface CardQueues {
  bulk: Queue<TracedJobData<ChunkJob>>;
  urgent: Queue<TracedJobData<CardJob>>;
}

export function createCardQueues(redis: Redis, names = ADMIT_CARD_QUEUES): CardQueues {
  return { bulk: createQueue<ChunkJob>(names.bulk, redis), urgent: createQueue<CardJob>(names.urgent, redis) };
}

export const chunkJobId = (batchId: string, chunkNo: number) => `${batchId}-${chunkNo}`;
export const cardJobId = (cardId: string) => `card-${cardId}`;

export async function enqueueBatch(queues: CardQueues, batchId: string, chunkCount: number): Promise<void> {
  for (let chunkNo = 0; chunkNo < chunkCount; chunkNo++) {
    await enqueue(queues.bulk, 'chunk', { batchId, chunkNo }, { jobId: chunkJobId(batchId, chunkNo), priority: PRIORITY.BULK });
  }
}

export async function enqueueUrgentCard(queues: CardQueues, cardId: string): Promise<void> {
  await enqueue(queues.urgent, 'card', { cardId }, { jobId: cardJobId(cardId), priority: PRIORITY.URGENT });
}

/**
 * Safety net, run every 30 s by one worker (BullMQ job scheduler): re-enqueue
 * every chunk and urgent card that still has PENDING cards older than a
 * minute. After-commit enqueues are a fast path; if a process died between
 * commit and enqueue, this finds the work. Deterministic job ids make it
 * harmless when the job already exists.
 */
export async function sweepPendingCards(db: Db, queues: CardQueues, olderThanMs = 60_000) {
  const cutoff = new Date(now().getTime() - olderThanMs); // created_at uses the same clock
  const chunks = await db.$queryRaw<{ batch_id: string; chunk_no: number }[]>`
    SELECT DISTINCT batch_id, chunk_no FROM admit_cards
     WHERE status = 'PENDING' AND batch_id IS NOT NULL AND created_at < ${cutoff}`;
  for (const c of chunks) {
    await enqueue(queues.bulk, 'chunk', { batchId: c.batch_id, chunkNo: c.chunk_no }, { jobId: chunkJobId(c.batch_id, c.chunk_no), priority: PRIORITY.BULK });
  }
  const singles = await db.admitCard.findMany({
    where: { status: 'PENDING', batchId: null, createdAt: { lt: cutoff } },
    select: { id: true },
  });
  for (const s of singles) await enqueueUrgentCard(queues, s.id);
  return { chunks: chunks.length, singles: singles.length };
}
