/**
 * Each service has its own generated Prisma client (its own schema, its own
 * database), so shared code cannot import a specific PrismaClient type.
 *
 * Instead the shared helpers depend only on the two raw-SQL methods every
 * Prisma client and every Prisma transaction client has. All the tables they
 * touch (outbox, processed_events) are declared in every service's schema with
 * the same column names.
 */
export interface SqlClient {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/** A Prisma client that can open an interactive transaction. */
export interface TransactionalClient<Tx extends SqlClient = SqlClient> extends SqlClient {
  $transaction<R>(fn: (tx: Tx) => Promise<R>, options?: { timeout?: number; maxWait?: number }): Promise<R>;
}
