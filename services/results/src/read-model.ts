import type Redis from 'ioredis';
import { logger, now } from '@pariksha/shared';
import type { Db } from './db';

/**
 * The result-day read model (Scenario 12): everything a lookup needs, in Redis.
 *
 *   results:rev:{revisionId}         hash  rollNumber -> compact JSON of that candidate's line
 *   results:rev:{revisionId}:ready   string = row count, set once the hash is fully loaded
 *   results:pointer                  string = JSON { current, previous }   <- the ONE switch
 *
 * Each pointer entry is { revisionId, revisionNo, liveFrom }. A revision is
 * loaded into its own hash BEFORE its announced minute, then the pointer is
 * written with that minute in it. Every lookup decides on the server, with the
 * shared controllable clock: serve `current` if now >= current.liveFrom, else
 * `previous` if it is live, else "not yet published". So the change happens at
 * the same instant for every request on every API instance, and writing one
 * key is the whole switch.
 *
 * The read model holds nothing that is not in the results database:
 * syncReadModel() rebuilds hashes and pointer from it (run every few seconds
 * by the worker, and on demand), so wiping Redis heals itself.
 */

export const POINTER_KEY = 'results:pointer';
export const revKey = (revisionId: string) => `results:rev:${revisionId}`;
const readyKey = (revisionId: string) => `results:rev:${revisionId}:ready`;

export interface PointerEntry {
  revisionId: string;
  revisionNo: number;
  liveFrom: string; // ISO
}
export interface Pointer {
  publicationId: string;
  current: PointerEntry;
  previous: PointerEntry | null;
}

/** What is stored per candidate (compact keys: 9 lakh of these per revision). */
export interface Line {
  a: string; // applicantId
  n: string; // name
  d: string; // date of birth YYYY-MM-DD
  s: number; // shift
  q: number; // raw quarters
  h: number; // normalised hundredths
  w: number; // wrong answers
  k: number; // rank
}

/** Which revision is visible right now, per the pointer and the clock. */
export function visibleEntry(p: Pointer | null, at: Date = now()): PointerEntry | null {
  if (!p) return null;
  if (at.getTime() >= Date.parse(p.current.liveFrom)) return p.current;
  if (p.previous && at.getTime() >= Date.parse(p.previous.liveFrom)) return p.previous;
  return null;
}

/**
 * The pointer, cached in-process for up to 1 s (at 20 lakh lookups an hour this
 * saves a Redis round trip per request). Safe: the pointer is written well before
 * a revision's minute, and the minute itself is compared on every request.
 */
let cached: { at: number; value: Pointer | null } | null = null;
export async function readPointer(redis: Redis, maxAgeMs = 1000): Promise<Pointer | null> {
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.value;
  const raw = await redis.get(POINTER_KEY);
  const value = raw ? (JSON.parse(raw) as Pointer) : null;
  cached = { at: Date.now(), value };
  return value;
}
export function clearPointerCache(): void {
  cached = null;
}

export async function readLine(redis: Redis, revisionId: string, rollNumber: string): Promise<Line | null> {
  const raw = await redis.hget(revKey(revisionId), rollNumber);
  return raw ? (JSON.parse(raw) as Line) : null;
}

/** Load one revision's rows into its hash (if not already fully loaded). */
export async function loadRevision(db: Db, redis: Redis, revisionId: string): Promise<number> {
  const ready = await redis.get(readyKey(revisionId));
  if (ready) return Number(ready);
  let loaded = 0;
  let afterRank = 0;
  for (;;) {
    const rows = await db.resultRow.findMany({ where: { revisionId, rank: { gt: afterRank } }, orderBy: { rank: 'asc' }, take: 10_000 });
    if (rows.length === 0) break;
    const pipe = redis.pipeline();
    for (const r of rows) {
      const line: Line = { a: r.applicantId, n: r.name, d: r.dateOfBirth.toISOString().slice(0, 10), s: r.shift, q: r.rawQuarters, h: r.normalisedHundredths, w: r.wrong, k: r.rank };
      pipe.hset(revKey(revisionId), r.rollNumber, JSON.stringify(line));
    }
    await pipe.exec();
    loaded += rows.length;
    afterRank = rows[rows.length - 1].rank;
  }
  await redis.set(readyKey(revisionId), String(loaded));
  return loaded;
}

/** The pointer the database says should exist (null if nothing is built yet). */
export async function desiredPointer(db: Db): Promise<Pointer | null> {
  const revisions = await db.resultRevision.findMany({
    where: { status: { in: ['BUILT', 'LIVE', 'SUPERSEDED'] } },
    orderBy: { revisionNo: 'desc' },
    take: 2,
  });
  if (revisions.length === 0) return null;
  const entry = (r: (typeof revisions)[number]): PointerEntry => ({ revisionId: r.id, revisionNo: r.revisionNo, liveFrom: r.liveFrom.toISOString() });
  return { publicationId: revisions[0].publicationId, current: entry(revisions[0]), previous: revisions[1] ? entry(revisions[1]) : null };
}

/**
 * Make Redis match the database: load the hashes the pointer needs, then
 * write the pointer. The pointer is written LAST, so it never refers to a
 * half-loaded revision.
 */
export async function syncReadModel(db: Db, redis: Redis): Promise<{ pointer: Pointer | null; changed: boolean }> {
  const want = await desiredPointer(db);
  if (!want) return { pointer: null, changed: false };
  for (const e of [want.current, want.previous]) if (e) await loadRevision(db, redis, e.revisionId);
  const have = await redis.get(POINTER_KEY);
  const wantJson = JSON.stringify(want);
  if (have === wantJson) return { pointer: want, changed: false };
  await redis.set(POINTER_KEY, wantJson);
  clearPointerCache();
  logger.info('result read model pointer written', { current: want.current, previous: want.previous });
  return { pointer: want, changed: true };
}

/** Wipe the read model completely (tests, and to demonstrate a rebuild). */
export async function wipeReadModel(redis: Redis): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'results:*', 'COUNT', 1000);
    if (keys.length > 0) await redis.unlink(...keys);
    cursor = next;
  } while (cursor !== '0');
  clearPointerCache();
}
