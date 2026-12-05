import { createQueue, createRedis, logger, onShutdown, startClockSync, startOutboxRelay } from '@pariksha/shared';
import { createResultsApp } from './app';
import { prisma } from './db';
import type { BuildJob } from './publish';
import { RESULTS_QUEUES } from './queues';
import { HttpScoringClient } from './scoring-client';
import { ResultsStorage } from './storage';

// HTTP API of the results service: result-day lookups (from Redis), the
// publication admin endpoints, and this service's outbox relay. It needs
// Redis and its own database only; scoring is called only to schedule.

const port = Number(process.env.PORT ?? 3000);
const redis = createRedis();
const storage = new ResultsStorage();
const buildQueue = createQueue<BuildJob>(RESULTS_QUEUES.build, redis);

const app = createResultsApp({ db: prisma, redis, storage, scoring: new HttpScoringClient(), buildQueue });

const server = app.listen(port, () => logger.info('results service listening', { port }));
const stopClockSync = startClockSync(redis);
const stopRelay = startOutboxRelay(prisma, redis);
void storage.ensureBucket().catch((err) => logger.warn('could not ensure bucket', { err }));

onShutdown(async () => {
  server.close();
  stopClockSync();
  await stopRelay();
  await buildQueue.close();
  await prisma.$disconnect();
  redis.disconnect();
});
