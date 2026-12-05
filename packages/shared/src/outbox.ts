import { Queue } from 'bullmq';
import type Redis from 'ioredis';
import type { SqlClient, TransactionalClient } from './db';
import type { EventEnvelope } from './events';
import { logger } from './logger';
import { SUBSCRIPTIONS, subscriberQueues, type ServiceName } from './subscriptions';

/**
 * Transactional outbox.
 *
 * Problem: a service that writes to its database and then publishes to the
 * broker can crash between the two, leaving its state and its announcements
 * disagreeing.
 *
 * Fix: the event is written to an `outbox` table in the SAME database
 * transaction as the business change. Either both are committed or neither is.
 * A separate relay loop later copies committed outbox rows to the broker.
 *
 * Delivery is therefore at-least-once (the relay may publish a row again if it
 * crashes after publishing but before marking it). Consumers de-duplicate by
 * eventId (see consumer.ts), and BullMQ also drops a second job with the same
 * jobId while the first still exists.
 */

/** Write an event to the outbox. Call it with the transaction client `tx`. */
export async function writeOutbox(tx: SqlClient, event: EventEnvelope): Promise<void> {
  await tx.$executeRawUnsafe(
    `INSERT INTO outbox (event_id, type, version, trace_id, envelope)
     VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
    event.eventId,
    event.type,
    event.version,
    event.traceId,
    JSON.stringify(event),
  );
}

/**
 * Write many events in one statement (one parameter per column via unnest).
 * Same transaction rules as writeOutbox; used where a single transaction
 * announces hundreds of things at once.
 */
export async function writeOutboxMany(tx: SqlClient, events: EventEnvelope[]): Promise<void> {
  if (events.length === 0) return;
  await tx.$executeRawUnsafe(
    `INSERT INTO outbox (event_id, type, version, trace_id, envelope)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::int[], $4::text[], $5::jsonb[])`,
    events.map((e) => e.eventId),
    events.map((e) => e.type),
    events.map((e) => e.version),
    events.map((e) => e.traceId),
    events.map((e) => JSON.stringify(e)),
  );
}

interface OutboxRow {
  event_id: string;
  envelope: EventEnvelope;
}

export interface RelayOptions {
  batchSize?: number;
  subscriptions?: Record<string, ServiceName[]>;
}

/**
 * Publish one batch of unpublished outbox rows. Returns how many rows it handled.
 *
 * FOR UPDATE SKIP LOCKED makes it safe to run many relays at once: each relay
 * locks the rows it picked, and other relays skip those rows instead of waiting
 * or publishing them too. If a relay dies, its transaction rolls back, the
 * locks are released, and another relay picks the rows up.
 *
 * Because relays skip each other's rows, events are not globally ordered.
 * Consumers must cope with out-of-order delivery (they have to anyway, since
 * retries also reorder).
 */
export async function relayOnce(
  db: TransactionalClient,
  getQueue: (name: string) => Queue,
  options: RelayOptions = {},
): Promise<number> {
  const batchSize = options.batchSize ?? 100;
  const subscriptions = options.subscriptions ?? SUBSCRIPTIONS;

  return db.$transaction(
    async (tx) => {
      const rows = await tx.$queryRawUnsafe<OutboxRow[]>(
        `SELECT event_id::text AS event_id, envelope
           FROM outbox
          WHERE published_at IS NULL
          ORDER BY id
          LIMIT $1::int
          FOR UPDATE SKIP LOCKED`,
        batchSize,
      );
      if (rows.length === 0) return 0;

      for (const { envelope } of rows) {
        const queues = subscriberQueues(envelope.type, subscriptions);
        if (queues.length === 0) logger.debug('event has no subscribers', { traceId: envelope.traceId, type: envelope.type });
        for (const queueName of queues) {
          // jobId = eventId: a re-publish of the same event into the same queue is ignored by BullMQ.
          await getQueue(queueName).add(envelope.type, envelope, { jobId: envelope.eventId });
        }
      }

      await tx.$executeRawUnsafe(
        `UPDATE outbox SET published_at = now() WHERE event_id = ANY($1::uuid[])`,
        rows.map((r) => r.event_id),
      );
      return rows.length;
    },
    { timeout: 30_000 },
  );
}

/**
 * Run the relay forever: drain batches back-to-back while there is work,
 * otherwise poll every `intervalMs`. Returns a stop function.
 */
export function startOutboxRelay(
  db: TransactionalClient,
  connection: Redis,
  options: RelayOptions & { intervalMs?: number } = {},
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? 500;
  const queues = new Map<string, Queue>();
  const getQueue = (name: string) => {
    let q = queues.get(name);
    if (!q) {
      q = new Queue(name, { connection });
      queues.set(name, q);
    }
    return q;
  };

  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        const handled = await relayOnce(db, getQueue, options);
        if (handled > 0) {
          logger.debug('outbox relay published batch', { count: handled });
          continue; // more may be waiting
        }
      } catch (err) {
        logger.error('outbox relay batch failed; will retry', { err });
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();

  return async () => {
    stopped = true;
    await loop;
    await Promise.all([...queues.values()].map((q) => q.close()));
  };
}
