import {
  EVENT_TYPES,
  createQueue,
  createRedis,
  createWorker,
  logger,
  onShutdown,
  startClockSync,
  startEventConsumer,
} from '@pariksha/shared';
import { loadConfig } from './config';
import { prisma, type Tx } from './db';
import { onApplicationSubmitted } from './fees';
import { HttpGatewayClient } from './gateway';
import { processRefunds, reconcileStaleOrders } from './reconcile';

// Background worker for the payments service: a separate process (same image,
// different command) so it can be scaled, stopped or killed on its own.
//  - consumes the "payments.events" inbox (ApplicationSubmitted -> fee record)
//  - runs reconciliation and refunds from the "payments.maintenance" queue.
//    BullMQ job schedulers put ONE job per interval on that queue, however
//    many worker copies run, and whichever copy is free takes it.

const config = loadConfig();
const redis = createRedis();
const gateway = new HttpGatewayClient(process.env.GATEWAY_URL ?? 'http://payment-gateway:4001', Number(process.env.GATEWAY_TIMEOUT_MS ?? 2000));
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 4);
const stopClockSync = startClockSync(redis);

const eventWorker = startEventConsumer({
  service: 'payments',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency },
  handlers: {
    [EVENT_TYPES.ApplicationSubmitted]: (event, tx: Tx) => onApplicationSubmitted(event, tx, config),
    'system.ping': async (event, _tx: Tx) => {
      logger.info('pong', { from: event.producer, eventId: event.eventId });
    },
  },
});

const MAINTENANCE_QUEUE = 'payments.maintenance';
const maintenanceQueue = createQueue<object>(MAINTENANCE_QUEUE, redis);
void maintenanceQueue.upsertJobScheduler(
  'reconcile',
  { every: Number(process.env.RECONCILE_EVERY_MS ?? 30_000) },
  { name: 'reconcile', data: { traceId: 'scheduler-reconcile' } },
);
void maintenanceQueue.upsertJobScheduler(
  'refunds',
  { every: Number(process.env.REFUNDS_EVERY_MS ?? 10_000) },
  { name: 'refunds', data: { traceId: 'scheduler-refunds' } },
);

const maintenanceWorker = createWorker<object>(MAINTENANCE_QUEUE, redis, async (job) => {
  if (job.name === 'reconcile') return reconcileStaleOrders(prisma, gateway, config.reconcileAfterMs);
  if (job.name === 'refunds') return processRefunds(prisma, gateway);
  logger.warn('unknown maintenance job', { name: job.name });
});

logger.info('payments worker started', { queues: [eventWorker.name, MAINTENANCE_QUEUE], concurrency });

onShutdown(async () => {
  await Promise.all([eventWorker.close(), maintenanceWorker.close()]);
  await maintenanceQueue.close();
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
