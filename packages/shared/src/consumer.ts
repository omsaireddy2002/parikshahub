import type { Worker } from 'bullmq';
import type Redis from 'ioredis';
import type { SqlClient, TransactionalClient } from './db';
import type { EventEnvelope } from './events';
import { logger } from './logger';
import { createWorker, type WorkerOptions } from './queues';
import { eventQueueName, type ServiceName } from './subscriptions';

/**
 * Idempotent consumer.
 *
 * Events can arrive twice (relay re-publish, BullMQ retry after a crash) or
 * late. To make handling happen exactly once in effect, the consumer records
 * the eventId in its own `processed_events` table in the SAME transaction as
 * the handler's writes:
 *
 *   BEGIN
 *     INSERT INTO processed_events (consumer, event_id) ... ON CONFLICT DO NOTHING
 *     -> 0 rows inserted: already handled, skip
 *     -> 1 row inserted:  run the handler with the same transaction
 *   COMMIT
 *
 * If the handler throws, the whole transaction (including the marker) rolls
 * back and the job is retried. If two copies get the same event at the same
 * moment, the second INSERT waits on the first's primary-key lock and then
 * finds the row, so only one handler's changes are committed.
 */
export async function handleEventOnce<Tx extends SqlClient>(
  db: TransactionalClient<Tx>,
  consumer: string,
  event: EventEnvelope,
  handler: (tx: Tx) => Promise<unknown>,
  options: { timeoutMs?: number } = {},
): Promise<'processed' | 'duplicate'> {
  return db.$transaction(async (tx) => {
    const inserted = await tx.$executeRawUnsafe(
      `INSERT INTO processed_events (consumer, event_id, event_type)
       VALUES ($1, $2::uuid, $3)
       ON CONFLICT (consumer, event_id) DO NOTHING`,
      consumer,
      event.eventId,
      event.type,
    );
    if (inserted === 0) return 'duplicate' as const;
    await handler(tx);
    return 'processed' as const;
  }, { timeout: options.timeoutMs ?? 5000, maxWait: 10_000 });
}

/**
 * A handler does its database work with `tx`. It may return a function to run
 * AFTER the transaction has committed (e.g. putting jobs on a queue for rows
 * it just created). If the process dies before that function runs, the work
 * it would have done must be recoverable some other way (e.g. a sweeper):
 * after-commit steps are a fast path, not a guarantee.
 */
export type EventHandler<Tx extends SqlClient> = (event: EventEnvelope, tx: Tx) => Promise<void | (() => Promise<void>)>;

/**
 * Start a worker on a service's event inbox ("<service>.events") that routes
 * each event to the handler for its type, exactly once per eventId.
 *
 * Unknown event types are acknowledged and logged, not failed: a newer
 * producer may emit events this consumer does not care about yet.
 */
export function startEventConsumer<Tx extends SqlClient>(opts: {
  service: ServiceName;
  db: TransactionalClient<Tx>;
  connection: Redis;
  handlers: Record<string, EventHandler<Tx>>;
  workerOptions?: WorkerOptions;
  /** Longest a handler's transaction may run (default 5 s; bulk handlers need more). */
  transactionTimeoutMs?: number;
}): Worker {
  const queueName = eventQueueName(opts.service);
  return createWorker<EventEnvelope>(
    queueName,
    opts.connection,
    async (job) => {
      const event = job.data;
      const handler = opts.handlers[event.type];
      if (!handler) {
        logger.warn('no handler for event type; ignoring', { type: event.type, version: event.version, eventId: event.eventId });
        return;
      }
      // Captured inside the transaction, run only after it has committed.
      const after: { fn?: () => Promise<void> } = {};
      const outcome = await handleEventOnce(opts.db, `${opts.service}:${event.type}`, event, async (tx) => {
        after.fn = (await handler(event, tx)) ?? undefined;
      }, { timeoutMs: opts.transactionTimeoutMs });
      logger.info('event consumed', { type: event.type, version: event.version, eventId: event.eventId, outcome });
      if (outcome === 'processed' && after.fn) await after.fn();
    },
    opts.workerOptions,
  );
}
