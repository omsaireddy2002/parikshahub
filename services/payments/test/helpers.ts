import { PrismaClient } from '../generated/prisma';

/**
 * Test helpers. Tests run against test_db (see the `tests` service in
 * docker-compose.yml), which is migrated with the payments schema. Every
 * service schema has identical outbox/processed_events tables, so what holds
 * here holds for all of them.
 */
export const prisma = new PrismaClient();

/** A stand-in "business" table, so outbox tests do not depend on any real feature. */
export async function createScratchTable(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `CREATE TABLE IF NOT EXISTS test_business_rows (id text PRIMARY KEY, note text NOT NULL)`,
  );
}

export async function resetTables(): Promise<void> {
  await prisma.$executeRawUnsafe(`TRUNCATE outbox, processed_events, test_business_rows`);
}
