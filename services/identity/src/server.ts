import { createRedis, logger, onShutdown } from '@pariksha/shared';
import { PrismaClient } from '../generated/prisma';
import { createIdentityApp } from './app';

// Identity service: logins and roles (no worker, no events: it only signs tokens).

const port = Number(process.env.PORT ?? 3000);
const prisma = new PrismaClient();
const redis = createRedis();
const server = createIdentityApp({ db: prisma, redis }).listen(port, () => logger.info('identity service listening', { port }));

onShutdown(async () => {
  server.close();
  await prisma.$disconnect();
  redis.disconnect();
});
