import { EVENT_TYPES, createQueue, createRedis, logger, onShutdown, startClockSync, startEventConsumer } from '@pariksha/shared';
import { prisma, type Tx } from './db';
import { onKeyRevised, onShiftRescored } from './process';
import { closeQueues, createScoringQueues, SCORING_QUEUES } from './queues';
import { onSeatsAssigned } from './roster';
import { onObjectionPaid } from './objections';
import { SheetStorage } from './storage';
import { startScoringConsumers } from './workers';

// Background worker for the scoring service: a separate process (same image,
// different command) so it can be scaled (docker compose up -d --scale
// scoring-worker=4), stopped or killed on its own.
//  - "scoring.events": SeatsAssigned (roster), KeyRevised and ShiftRescored (process manager)
//  - scoring.ingest / scoring.rescore / scoring.normalise / scoring.maintenance (see workers.ts)

const redis = createRedis();
const storage = new SheetStorage();
const queues = createScoringQueues(redis);
const stopClockSync = startClockSync(redis);

const eventWorker = startEventConsumer({
  service: 'scoring',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency: Number(process.env.WORKER_CONCURRENCY ?? 4) },
  transactionTimeoutMs: 60_000,
  handlers: {
    [EVENT_TYPES.SeatsAssigned]: onSeatsAssigned,
    [EVENT_TYPES.ObjectionPaid]: onObjectionPaid,
    [EVENT_TYPES.KeyRevised]: (event, tx: Tx) => onKeyRevised(event, tx, queues),
    [EVENT_TYPES.ShiftRescored]: (event, tx: Tx) => onShiftRescored(event, tx, queues),
    'system.ping': async (event, _tx: Tx) => {
      logger.info('pong', { from: event.producer, eventId: event.eventId });
    },
  },
});

const consumers = startScoringConsumers(prisma, redis, { storage, queues });
const maintenanceQueue = createQueue<object>(SCORING_QUEUES.maintenance, redis);
void maintenanceQueue.upsertJobScheduler('sweep', { every: 30_000 }, { name: 'sweep', data: { traceId: 'scheduler-scoring-sweep' } });
void storage.ensureBucket().catch((err) => logger.warn('could not ensure bucket', { err }));

logger.info('scoring worker started', { queues: [eventWorker.name, ...Object.values(SCORING_QUEUES)] });

onShutdown(async () => {
  await Promise.all([eventWorker.close(), consumers.close()]);
  await Promise.all([maintenanceQueue.close(), closeQueues(queues)]);
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
