import { EVENT_TYPES, createRedis, logger, onShutdown, startClockSync, startEventConsumer } from '@pariksha/shared';
import { onFeeSettled } from './applications';
import { prisma, type Tx } from './db';

// Background worker for the allocation service: a separate process (same image,
// different command) so it can be scaled, stopped or killed on its own.
// It consumes this service's event inbox ("allocation.events").

const redis = createRedis();
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 4);
const stopClockSync = startClockSync(redis);

const worker = startEventConsumer({
  service: 'allocation',
  db: prisma,
  connection: redis,
  workerOptions: { concurrency },
  handlers: {
    [EVENT_TYPES.FeeSettled]: onFeeSettled,
    'system.ping': async (event, _tx: Tx) => {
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
