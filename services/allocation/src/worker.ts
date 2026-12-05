import { UnrecoverableError } from 'bullmq';
import { EVENT_TYPES, createRedis, createWorker, logger, onShutdown, startClockSync, startEventConsumer } from '@pariksha/shared';
import { loadAdmitCardConfig } from './admit-cards/config';
import { onAllocationCompleted } from './admit-cards/issue';
import { createCardQueues } from './admit-cards/queues';
import { StatusCache } from './admit-cards/status-cache';
import { ALLOCATION_RUNS_QUEUE, createRunsQueue, requeueStrandedRuns, type RunJob } from './allocation/queue';
import { executeCancellation } from './allocation/cancel';
import { executeRun } from './allocation/run';
import { onFeeSettled } from './applications';
import { prisma, type Tx } from './db';

// Background worker for the allocation service: a separate process (same image,
// different command) so it can be scaled, stopped or killed on its own.
//  - "allocation.events": event inbox (FeeSettled -> application ELIGIBLE;
//                          AllocationCompleted -> create the run's admit cards)
//  - "allocation.runs":   allocation runs and centre cancellations (one at a time)

const redis = createRedis();
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 4);
const stopClockSync = startClockSync(redis);
const cardQueues = createCardQueues(redis);
const cardDeps = { queues: cardQueues, cache: new StatusCache(redis), config: loadAdmitCardConfig() };

const eventWorker = startEventConsumer({
  service: 'allocation',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency, lockDuration: 60_000 },
  // AllocationCompleted creates up to 9 lakh admit cards in one transaction.
  transactionTimeoutMs: 15 * 60_000,
  handlers: {
    [EVENT_TYPES.FeeSettled]: onFeeSettled,
    [EVENT_TYPES.AllocationCompleted]: (event, tx: Tx) => onAllocationCompleted(event, tx, cardDeps),
    'system.ping': async (event, _tx: Tx) => {
      logger.info('pong', { from: event.producer, eventId: event.eventId });
    },
  },
});

/**
 * Allocation runs. Concurrency 1 per worker (and an advisory lock in the
 * database across workers). If this process is killed mid-run, BullMQ notices
 * the job's lock has expired (lockDuration), marks it stalled and gives it to
 * another worker; the half-done database transaction has already rolled back.
 */
const runsQueue = createRunsQueue(redis);
const runWorker = createWorker<RunJob>(
  ALLOCATION_RUNS_QUEUE,
  redis,
  async (job) => {
    if (job.data.cancellationId) {
      // Centre cancellation: a FAILED outcome is final (someone cannot be moved; see its report).
      return executeCancellation(prisma, job.data.cancellationId);
    }
    const outcome = await executeRun(prisma, job.data.runId);
    if (outcome === 'failed') {
      // The data cannot be allocated as it is: retrying gives the same answer.
      throw new UnrecoverableError(`allocation run ${job.data.runId} failed; see its summary`);
    }
    return outcome;
  },
  { concurrency: 1, lockDuration: 60_000, maxStalledCount: 5 },
);
runWorker.on('failed', (job, err) => {
  // Last attempt used up by crashes/errors: do not leave the run looking RUNNING forever.
  if (job && !job.data.cancellationId && job.attemptsMade >= (job.opts.attempts ?? 1) && !(err instanceof UnrecoverableError)) {
    void prisma.allocationRun
      .updateMany({ where: { id: job.data.runId, status: { in: ['QUEUED', 'RUNNING'] } }, data: { status: 'FAILED', summary: { error: err.message } } })
      .catch((e) => logger.error('could not mark run failed', { e }));
  }
});

void requeueStrandedRuns(prisma, runsQueue).then((n) => n > 0 && logger.info('re-enqueued stranded allocation runs', { count: n }));

logger.info('allocation worker started', { queues: [eventWorker.name, ALLOCATION_RUNS_QUEUE], concurrency });

onShutdown(async () => {
  await Promise.all([eventWorker.close(), runWorker.close()]);
  await Promise.all([runsQueue.close(), cardQueues.bulk.close(), cardQueues.urgent.close()]);
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
