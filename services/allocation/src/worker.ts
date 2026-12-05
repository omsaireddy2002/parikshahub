import { createRedis, logger, onShutdown, startClockSync, startEventConsumer } from '@pariksha/shared';
import { prisma } from './db';

// Background worker for the allocation service: a separate process (same image,
// different command) so it can be scaled, stopped or killed on its own.
// For now it only consumes this service's event inbox ("allocation.events").

const redis = createRedis();
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 4);
const stopClockSync = startClockSync(redis);

const worker = startEventConsumer({
  service: 'allocation',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency },
  handlers: {
    'system.ping': async (event) => {
      logger.info('pong', { from: event.producer, eventId: event.eventId });
    },
  },
});

logger.info('allocation worker started', { queue: worker.name, concurrency });

onShutdown(async () => {
  await worker.close();
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
