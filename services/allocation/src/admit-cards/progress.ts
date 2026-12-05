import type Redis from 'ioredis';
import type { Db } from '../db';

export interface BatchProgress {
  batchId: string;
  runId: string;
  total: number;
  generated: number;
  pending: number;
  failed: number; // PENDING cards whose last attempt failed (still retried)
  ended: number; // superseded or withdrawn while the batch ran
  ratePerSecond: number | null;
  etaSeconds: number | null;
  chunkSize: number;
  firstGeneratedAt: string | null;
  lastGeneratedAt: string | null;
}

/**
 * Batch progress, computed in one GROUP BY over the batch's cards and cached
 * in Redis for 2 seconds: thousands of people refreshing the status page
 * during generation cost Postgres one query every 2 seconds, not one each.
 * Rate = cards generated / time between the first and last generated card.
 */
export async function batchProgress(db: Db, redis: Redis, batchId: string): Promise<BatchProgress | null> {
  const cacheKey = `admitcard:progress:${batchId}`;
  const cached = await redis.get(cacheKey).catch(() => null);
  if (cached) return JSON.parse(cached) as BatchProgress;

  const batch = await db.admitCardBatch.findUnique({ where: { id: batchId } });
  if (!batch) return null;
  const rows = await db.$queryRaw<{ status: string; n: number; failed: number; first: Date | null; last: Date | null }[]>`
    SELECT status::text, count(*)::int AS n,
           count(*) FILTER (WHERE last_error IS NOT NULL)::int AS failed,
           min(generated_at) AS first, max(generated_at) AS last
      FROM admit_cards WHERE batch_id = ${batchId}
     GROUP BY status`;
  const by = (s: string) => rows.find((r) => r.status === s);
  const generated = by('GENERATED')?.n ?? 0;
  const pending = by('PENDING')?.n ?? 0;
  const first = by('GENERATED')?.first ?? null;
  const last = by('GENERATED')?.last ?? null;
  const seconds = first && last ? (last.getTime() - first.getTime()) / 1000 : 0;
  const rate = generated > 1 && seconds > 0 ? generated / seconds : null;

  const progress: BatchProgress = {
    batchId,
    runId: batch.runId,
    total: batch.total,
    generated,
    pending,
    failed: by('PENDING')?.failed ?? 0,
    ended: (by('SUPERSEDED')?.n ?? 0) + (by('WITHDRAWN')?.n ?? 0),
    ratePerSecond: rate === null ? null : Math.round(rate * 10) / 10,
    etaSeconds: rate === null ? null : Math.round(pending / rate),
    chunkSize: batch.chunkSize,
    firstGeneratedAt: first?.toISOString() ?? null,
    lastGeneratedAt: last?.toISOString() ?? null,
  };
  await redis.set(cacheKey, JSON.stringify(progress), 'PX', 2000).catch(() => undefined);
  return progress;
}

export async function latestBatchId(db: Db): Promise<string | null> {
  const b = await db.admitCardBatch.findFirst({ orderBy: { createdAt: 'desc' }, select: { id: true } });
  return b?.id ?? null;
}

/**
 * Rough place in the queue for a PENDING bulk card: chunks are taken roughly
 * in order, so the cards ahead are about (chunk start - cards generated).
 */
export function estimatePosition(chunkNo: number, p: BatchProgress): { cardsAhead: number; etaSeconds: number | null } {
  const cardsAhead = Math.max(0, chunkNo * p.chunkSize - p.generated);
  return { cardsAhead, etaSeconds: p.ratePerSecond ? Math.round(cardsAhead / p.ratePerSecond) : null };
}
