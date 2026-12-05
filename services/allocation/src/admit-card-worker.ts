import {
  createQueue,
  createRedis,
  createWorker,
  logger,
  onShutdown,
  startClockSync,
} from '@pariksha/shared';
import { loadAdmitCardConfig } from './admit-cards/config';
import type { GenerateDeps } from './admit-cards/generate';
import { ADMIT_CARD_QUEUES, createCardQueues, sweepPendingCards } from './admit-cards/queues';
import { StatusCache } from './admit-cards/status-cache';
import { Storage } from './admit-cards/storage';
import { startCardConsumers } from './admit-cards/workers';
import { prisma } from './db';

// Admit card worker: renders PDFs. Its own container and start command, so it
// scales on its own (docker compose up -d --scale admit-card-worker=4) and can
// be killed without touching the API or the allocation worker.
//
// Each process consumes:
//   admit-cards.bulk         chunks of a batch (CARD_WORKER_CONCURRENCY jobs at once)
//   admit-cards.urgent       single cards (a reserved slot, so they never wait for bulk)
//   admit-cards.maintenance  the sweeper, scheduled once every 30 s across all workers
//
// If this process is killed mid-chunk, BullMQ notices the job's lock has
// expired, marks the job stalled and hands it to another worker; that retry
// skips the cards already GENERATED.

const redis = createRedis();
const config = loadAdmitCardConfig();
const storage = new Storage(config);
const deps: GenerateDeps = { db: prisma, storage, cache: new StatusCache(redis), config };
const concurrency = Number(process.env.CARD_WORKER_CONCURRENCY ?? 2);
const cardParallelism = Number(process.env.CARD_PARALLELISM ?? 4);
const stopClockSync = startClockSync(redis);

const consumers = startCardConsumers(deps, redis, { concurrency, cardParallelism });

const queues = createCardQueues(redis);
const maintenanceQueue = createQueue<object>(ADMIT_CARD_QUEUES.maintenance, redis);
void maintenanceQueue.upsertJobScheduler('sweep', { every: 30_000 }, { name: 'sweep', data: { traceId: 'scheduler-card-sweep' } });
const maintenanceWorker = createWorker<object>(ADMIT_CARD_QUEUES.maintenance, redis, async () => {
  const swept = await sweepPendingCards(prisma, queues);
  if (swept.chunks + swept.singles > 0) logger.info('admit card sweep re-enqueued work', swept);
  return swept;
});

void storage.ensureBuckets().catch((err) => logger.warn('could not ensure buckets', { err }));
logger.info('admit card worker started', { concurrency, cardParallelism });

onShutdown(async () => {
  await Promise.all([consumers.close(), maintenanceWorker.close()]);
  await Promise.all([maintenanceQueue.close(), queues.bulk.close(), queues.urgent.close()]);
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
