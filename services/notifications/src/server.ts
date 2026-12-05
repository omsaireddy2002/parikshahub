import { createRedis, logger, onShutdown, startClockSync } from '@pariksha/shared';
import { createNotificationsApp } from './app';
import { loadConfig } from './config';
import { prisma } from './db';
import { ensureDepartments } from './departments';

// HTTP API of the notifications service: vendor receipts, the report, alerts,
// department delivery status. Sending happens in the worker process.

const port = Number(process.env.PORT ?? 3000);
const redis = createRedis();
const config = loadConfig();
const app = createNotificationsApp({ db: prisma, redis, config });

const server = app.listen(port, () => logger.info('notifications service listening', { port }));
const stopClockSync = startClockSync(redis);
void ensureDepartments(prisma, config).catch((err) => logger.warn('could not register departments', { err }));

onShutdown(async () => {
  server.close();
  stopClockSync();
  await prisma.$disconnect();
  redis.disconnect();
});
