import { PrismaClient, type Prisma } from '../generated/prisma';

// One client per process. DATABASE_URL points at this service's own database.
export const prisma = new PrismaClient();

export type Db = PrismaClient;
export type Tx = Prisma.TransactionClient;
