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
import { onObjectionDecided, onObjectionFiled } from './objections';
import { HttpGatewayClient } from './gateway';
import { processRefunds, reconcileStaleOrders } from './reconcile';

// Background worker for the payments service: a separate process (same image,
// different command) so it can be scaled, stopped or killed on its own.
//  - consumes the "payments.events" inbox (ApplicationSubmitted -> exam fee; ObjectionFiled ->
//    objection fees; ObjectionDecided -> refunds for upheld objections)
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
    [EVENT_TYPES.ObjectionFiled]: (event, tx: Tx) => onObjectionFiled(event, tx, config),
    [EVENT_TYPES.ObjectionDecided]: onObjectionDecided,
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
  if (job.name === 'refunds') {
    // Drain the backlog in batches (an upheld question can mean thousands of refunds),
    // up to 5,000 per job so one job never runs for too long.
    const total = { refunded: 0, failed: 0 };
    for (let i = 0; i < 100; i++) {
      const s = await processRefunds(prisma, gateway, 50);
      total.refunded += s.refunded;
      total.failed += s.failed;
      if (s.refunded + s.failed < 50 || s.refunded === 0) break;
    }
    return total;
  }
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
