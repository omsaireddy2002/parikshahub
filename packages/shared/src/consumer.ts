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
  handler: (tx: Tx) => Promise<void>,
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
  });
}

export type EventHandler<Tx extends SqlClient> = (event: EventEnvelope, tx: Tx) => Promise<void>;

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
      const outcome = await handleEventOnce(opts.db, `${opts.service}:${event.type}`, event, (tx) => handler(event, tx));
      logger.info('event consumed', { type: event.type, version: event.version, eventId: event.eventId, outcome });
    },
    opts.workerOptions,
  );
}
