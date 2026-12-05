import { createRedis, logger, onShutdown, startClockSync, startOutboxRelay } from '@pariksha/shared';
import { loadAdmitCardConfig } from './admit-cards/config';
import { createCardQueues } from './admit-cards/queues';
import { StatusCache } from './admit-cards/status-cache';
import { Storage } from './admit-cards/storage';
import { createAllocationApp } from './app';
import { prisma } from './db';

// HTTP API of the allocation service. It also runs this service's outbox relay,
// because the outbox lives in this service's database. Running several copies
// is safe: relays skip each other's rows (FOR UPDATE SKIP LOCKED).

const port = Number(process.env.PORT ?? 3000);
const redis = createRedis();

const config = loadAdmitCardConfig();
const storage = new Storage(config);
const queues = createCardQueues(redis);
const app = createAllocationApp({ db: prisma, redis, cards: { storage, cache: new StatusCache(redis), queues, config } });

// Buckets and the shared demo placeholder photos (idempotent; retried until MinIO answers).
const prepareStorage = (): Promise<void> =>
  storage.ensurePlaceholderPhotos().catch((err) => {
    logger.warn('object storage not ready; retrying', { err });
    return new Promise((r) => setTimeout(r, 2000)).then(prepareStorage);
  });
void prepareStorage();

const server = app.listen(port, () => logger.info('allocation service listening', { port }));
const stopClockSync = startClockSync(redis);
const stopRelay = startOutboxRelay(prisma, redis);

onShutdown(async () => {
  server.close();
  stopClockSync();
  await stopRelay();
  await Promise.all([queues.bulk.close(), queues.urgent.close()]);
  await prisma.$disconnect();
  redis.disconnect();
});
