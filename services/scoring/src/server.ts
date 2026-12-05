import { createRedis, logger, onShutdown, startClockSync, startOutboxRelay } from '@pariksha/shared';
import { createScoringApp } from './app';
import { prisma } from './db';
import { closeQueues, createScoringQueues } from './queues';
import { SheetStorage } from './storage';

// HTTP API of the scoring service (hub uploads, keys, processes, candidate
// views). It also runs this service's outbox relay. Running several copies is
// safe: relays skip each other's rows (FOR UPDATE SKIP LOCKED).

const port = Number(process.env.PORT ?? 3000);
const redis = createRedis();
const storage = new SheetStorage();
const queues = createScoringQueues(redis);

const app = createScoringApp({ db: prisma, redis, storage, queues });

const server = app.listen(port, () => logger.info('scoring service listening', { port }));
const stopClockSync = startClockSync(redis);
const stopRelay = startOutboxRelay(prisma, redis);

const prepare = (): Promise<void> =>
  storage.ensureBucket().catch((err) => {
    logger.warn('object storage not ready; retrying', { err });
    return new Promise((r) => setTimeout(r, 2000)).then(prepare);
  });
void prepare();

onShutdown(async () => {
  server.close();
  stopClockSync();
  await stopRelay();
  await closeQueues(queues);
  await prisma.$disconnect();
  redis.disconnect();
});
