import { PrismaClient } from '../generated/prisma';

/**
 * Allocation integration tests use the `allocation` schema inside test_db
 * (ALLOCATION_TEST_DATABASE_URL, migrated with the allocation migrations by
 * the `tests` service), so they never touch a service's real database.
 */
export const prisma = new PrismaClient({ datasourceUrl: process.env.ALLOCATION_TEST_DATABASE_URL });

export async function resetAllocationTables(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE seat_moves, centre_cancellations, admit_cards, admit_card_batches, photo_changes, seat_allocations, allocation_runs, centre_shifts, centres, districts, applications, outbox, processed_events`,
  );
}

export async function newRun(): Promise<string> {
  const run = await prisma.allocationRun.create({ data: { status: 'QUEUED', requestedAt: new Date() } });
  return run.id;
}
