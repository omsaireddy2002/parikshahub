import { PrismaClient } from '../generated/prisma';

// One client per process. DATABASE_URL points at this service's own database.
export const prisma = new PrismaClient();
