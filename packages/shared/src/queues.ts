import { Job, Queue, UnrecoverableError, Worker, type JobsOptions } from 'bullmq';
import type Redis from 'ioredis';
import { logger } from './logger';
import { currentTraceId, newTraceId, runWithTrace } from './trace';

/**
 * Queue and worker factory on top of BullMQ (which stores queues in Redis).
 *
 * What every queue gets:
 *  - retries with exponential back-off (1s, 2s, 4s, 8s, ...),
 *  - a dead-letter queue "<name>.dlq" for jobs that keep failing, so a poison
 *    message is parked for a human instead of retrying forever or blocking others,
 *  - priorities: lower number = more urgent (BullMQ semantics),
 *  - the trace ID carried inside every job and restored while it runs.
 */

export const PRIORITY = {
  URGENT: 1, // e.g. a single reissued admit card
  NORMAL: 5,
  BULK: 10, // e.g. a 9-lakh admit card run
} as const;

export const DEFAULT_ATTEMPTS = 5;
export const DEFAULT_BACKOFF_MS = 1000;

/** Every job's data carries the trace ID that caused it. */
export type TracedJobData<T> = T & { traceId: string };

export function dlqName(queueName: string): string {
  return `${queueName}.dlq`;
}

const defaultJobOptions: JobsOptions = {
  attempts: DEFAULT_ATTEMPTS,
  backoff: { type: 'exponential', delay: DEFAULT_BACKOFF_MS },
  // Keep a bounded history so Redis memory does not grow without limit.
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
};

export function createQueue<T extends object>(name: string, connection: Redis): Queue<TracedJobData<T>> {
  return new Queue<TracedJobData<T>>(name, { connection, defaultJobOptions });
}

/**
 * Add a job, stamping it with the current trace ID.
 * Pass `jobId` to make the add idempotent: BullMQ ignores a second job with
 * the same ID while the first still exists.
 */
export async function enqueue<T extends object>(
  queue: Queue<TracedJobData<T>>,
  jobName: string,
  data: T,
  opts: { jobId?: string; priority?: number; traceId?: string } = {},
): Promise<void> {
  const traceId = opts.traceId ?? currentTraceId() ?? newTraceId();
  const payload = { ...data, traceId } as TracedJobData<T>;
  // BullMQ's generic typing of `add` is awkward; the cast keeps call sites clean.
  await (queue as Queue).add(jobName, payload, {
    jobId: opts.jobId,
    priority: opts.priority ?? PRIORITY.NORMAL,
  });
}

export interface WorkerOptions {
  concurrency?: number;
  /**
   * Long jobs (e.g. an allocation run): how long a job's lock lasts. BullMQ
   * renews it while the worker is alive; if the worker dies, the job is
   * considered stalled once the lock expires and is handed to another worker.
   */
  lockDuration?: number;
  /** How many times a job may stall (worker died mid-job) before it is failed. */
  maxStalledCount?: number;
  /**
   * Global rate limit for the whole queue: at most `max` jobs start per
   * `duration` ms across ALL workers of this queue (kept in Redis by BullMQ).
   */
  limiter?: { max: number; duration: number };
}

/**
 * Start a worker for `queueName`. The processor runs inside the job's trace.
 * When a job has used all its attempts (or throws UnrecoverableError), a copy
 * is written to the dead-letter queue and an error is logged for alerting.
 */
export function createWorker<T extends object>(
  queueName: string,
  connection: Redis,
  processor: (job: Job<TracedJobData<T>>) => Promise<unknown>,
  options: WorkerOptions = {},
): Worker<TracedJobData<T>> {
  const dlq = new Queue(dlqName(queueName), { connection });

  const worker = new Worker<TracedJobData<T>>(
    queueName,
    (job) => runWithTrace(job.data.traceId ?? newTraceId(), () => processor(job)),
    {
      connection,
      concurrency: options.concurrency ?? 1,
      ...(options.lockDuration ? { lockDuration: options.lockDuration } : {}),
      ...(options.maxStalledCount !== undefined ? { maxStalledCount: options.maxStalledCount } : {}),
      ...(options.limiter ? { limiter: options.limiter } : {}),
    },
  );

  worker.on('failed', (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    const exhausted = job.attemptsMade >= maxAttempts || err instanceof UnrecoverableError;
    const fields = { traceId: job.data.traceId, queue: queueName, jobId: job.id, attempt: job.attemptsMade, err };
    if (!exhausted) {
      logger.warn('job failed, will retry', fields);
      return;
    }
    logger.error('job dead-lettered', fields);
    // The failed job also stays in BullMQ's failed set, so nothing is lost even
    // if this process dies before the DLQ copy is written.
    dlq
      .add(
        'dead-letter',
        { queue: queueName, jobId: job.id, name: job.name, data: job.data, failedReason: err.message },
        { jobId: `${queueName}-${job.id}`, removeOnComplete: false, removeOnFail: false },
      )
      .catch((dlqErr) => logger.error('failed to write dead-letter copy', { ...fields, dlqErr }));
  });

  worker.on('error', (err) => logger.error('worker error', { queue: queueName, err }));
  // A job whose worker died (lock expired) is put back on the queue for another worker.
  worker.on('stalled', (jobId) => logger.warn('stalled job re-queued (its worker died or froze)', { queue: queueName, jobId }));
  worker.on('closed', () => void dlq.close());

  return worker;
}
