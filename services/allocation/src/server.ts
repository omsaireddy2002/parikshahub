import { createRedis, logger, onShutdown, startClockSync, startOutboxRelay } from '@pariksha/shared';
import { createAllocationApp } from './app';
import { prisma } from './db';

// HTTP API of the allocation service. It also runs this service's outbox relay,
// because the outbox lives in this service's database. Running several copies
// is safe: relays skip each other's rows (FOR UPDATE SKIP LOCKED).

const port = Number(process.env.PORT ?? 3000);
const redis = createRedis();

const app = createAllocationApp({ db: prisma, redis });

const server = app.listen(port, () => logger.info('allocation service listening', { port }));
const stopClockSync = startClockSync(redis);
const stopRelay = startOutboxRelay(prisma, redis);

onShutdown(async () => {
  server.close();
  stopClockSync();
  await stopRelay();
  await prisma.$disconnect();
  redis.disconnect();
});
