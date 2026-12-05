import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { createQueue, enqueue, now, PRIORITY, type TracedJobData } from '@pariksha/shared';
import type { Db } from '../db';

/** Allocation runs are bulk work: their own queue, processed by the allocation worker. */
export const ALLOCATION_RUNS_QUEUE = 'allocation.runs';

export interface RunJob {
  runId: string;
  /** Set for a centre cancellation job (Scenario 3) instead of a full run. */
  cancellationId?: string;
}

export function createRunsQueue(redis: Redis): Queue<TracedJobData<RunJob>> {
  return createQueue<RunJob>(ALLOCATION_RUNS_QUEUE, redis);
}

/**
 * Record a run (QUEUED) and put it on the queue. jobId = runId, so adding the
 * same run twice is ignored by BullMQ. If the process dies between the insert
 * and the enqueue, the worker re-enqueues QUEUED runs when it starts
 * (requeueStrandedRuns), so no run is left waiting forever.
 */
export async function requestRun(db: Db, queue: Queue<TracedJobData<RunJob>>) {
  const run = await db.allocationRun.create({ data: { status: 'QUEUED', requestedAt: now() } });
  await enqueue(queue, 'allocate', { runId: run.id }, { jobId: run.id, priority: PRIORITY.BULK });
  return run;
}

export async function requeueStrandedRuns(db: Db, queue: Queue<TracedJobData<RunJob>>): Promise<number> {
  const stranded = await db.allocationRun.findMany({ where: { status: 'QUEUED' }, select: { id: true } });
  for (const { id } of stranded) await enqueue(queue, 'allocate', { runId: id }, { jobId: id, priority: PRIORITY.BULK });
  const cancellations = await db.centreCancellation.findMany({ where: { status: 'QUEUED' }, select: { id: true } });
  for (const { id } of cancellations) await enqueue(queue, 'cancel', { runId: '', cancellationId: id }, { jobId: `cancel-${id}`, priority: PRIORITY.URGENT });
  return stranded.length + cancellations.length;
}
