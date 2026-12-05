import { createRedis, logger, onShutdown, startClockSync, startOutboxRelay } from '@pariksha/shared';
import { createPaymentsApp } from './app';
import { loadConfig } from './config';
import { prisma } from './db';
import { HttpGatewayClient } from './gateway';

// HTTP API of the payments service. It also runs this service's outbox relay,
// because the outbox lives in this service's database. Running several copies
// is safe: relays skip each other's rows (FOR UPDATE SKIP LOCKED).

const port = Number(process.env.PORT ?? 3000);
const config = loadConfig();
const redis = createRedis();
const gateway = new HttpGatewayClient(process.env.GATEWAY_URL ?? 'http://payment-gateway:4001', Number(process.env.GATEWAY_TIMEOUT_MS ?? 2000));

const app = createPaymentsApp({ db: prisma, redis, gateway, config });

const server = app.listen(port, () => logger.info('payments service listening', { port }));
const stopClockSync = startClockSync(redis);
const stopRelay = startOutboxRelay(prisma, redis);

onShutdown(async () => {
  server.close();
  stopClockSync();
  await stopRelay();
  await prisma.$disconnect();
  redis.disconnect();
});
