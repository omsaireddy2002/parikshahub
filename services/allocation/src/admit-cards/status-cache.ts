import type Redis from 'ioredis';
import type { AdmitCard } from '../../generated/prisma';
import type { Db } from '../db';

/**
 * Read model for "where is my admit card?" (Scenario 6).
 *
 * One Redis hash per applicant: admitcard:{applicantId} -> { v, r, d }
 *   v = card version, r = status rank, d = JSON of what the status page needs.
 *
 * Writers: the worker when a card is GENERATED, the API when a card is
 * superseded, and any reader that missed (read-through from Postgres).
 * Writes go through a tiny Lua compare-and-set: a write wins only if it is a
 * newer version, or the same version further along (PENDING < GENERATED <
 * SUPERSEDED/WITHDRAWN). So a slow worker can never overwrite "v2 PENDING"
 * with "v1 GENERATED", whatever order the writes arrive in.
 *
 * Rebuild: the cache holds nothing that is not in admit_cards. If Redis is
 * wiped, reads fall back to Postgres and refill it on their own; or
 * rebuildStatusCache() reloads every candidate's latest card in pages.
 */

const RANK: Record<string, number> = { PENDING: 1, GENERATED: 2, SUPERSEDED: 3, WITHDRAWN: 3 };
const key = (applicantId: string) => `admitcard:${applicantId}`;

const CAS_SCRIPT = `
local cur = redis.call('HMGET', KEYS[1], 'v', 'r')
local v = tonumber(cur[1])
local r = tonumber(cur[2])
local nv = tonumber(ARGV[1])
local nr = tonumber(ARGV[2])
if (not v) or nv > v or (nv == v and nr > r) then
  redis.call('HSET', KEYS[1], 'v', ARGV[1], 'r', ARGV[2], 'd', ARGV[3])
  return 1
end
return 0`;

export interface CardStatusRecord {
  cardId: string;
  applicantId: string;
  version: number;
  status: 'PENDING' | 'GENERATED' | 'SUPERSEDED' | 'WITHDRAWN';
  batchId: string | null;
  chunkNo: number | null;
  objectKey: string | null;
  endReason: string | null;
}

export function toRecord(card: AdmitCard): CardStatusRecord {
  return {
    cardId: card.id,
    applicantId: card.applicantId,
    version: card.version,
    status: card.status,
    batchId: card.batchId,
    chunkNo: card.chunkNo,
    objectKey: card.objectKey,
    endReason: card.endReason,
  };
}

export class StatusCache {
  constructor(private readonly redis: Redis) {}

  async write(rec: CardStatusRecord): Promise<void> {
    await this.redis.eval(CAS_SCRIPT, 1, key(rec.applicantId), rec.version, RANK[rec.status], JSON.stringify(rec));
  }

  async writeMany(recs: CardStatusRecord[]): Promise<void> {
    const pipe = this.redis.pipeline();
    for (const rec of recs) pipe.eval(CAS_SCRIPT, 1, key(rec.applicantId), rec.version, RANK[rec.status], JSON.stringify(rec));
    await pipe.exec();
  }

  async read(applicantId: string): Promise<CardStatusRecord | null> {
    const d = await this.redis.hget(key(applicantId), 'd');
    return d ? (JSON.parse(d) as CardStatusRecord) : null;
  }
}

/** The candidate's latest card (highest version), straight from Postgres. */
export async function latestCard(db: Db, applicantId: string): Promise<AdmitCard | null> {
  return db.admitCard.findFirst({ where: { applicantId }, orderBy: { version: 'desc' } });
}

/** Cache first; on a miss (or an ended card, which may have a successor) ask Postgres and refill. */
export async function readStatus(db: Db, cache: StatusCache, applicantId: string): Promise<{ rec: CardStatusRecord | null; source: 'cache' | 'db' }> {
  try {
    const cached = await cache.read(applicantId);
    if (cached && (cached.status === 'PENDING' || cached.status === 'GENERATED')) return { rec: cached, source: 'cache' };
  } catch {
    // Redis down: serve from Postgres.
  }
  const card = await latestCard(db, applicantId);
  if (!card) return { rec: null, source: 'db' };
  const rec = toRecord(card);
  await cache.write(rec).catch(() => undefined);
  return { rec, source: 'db' };
}

/** Reload every candidate's latest card into Redis, 10,000 at a time. */
export async function rebuildStatusCache(db: Db, cache: StatusCache): Promise<number> {
  let after = '00000000-0000-0000-0000-000000000000';
  let total = 0;
  for (;;) {
    const page = await db.$queryRaw<AdmitCard[]>`
      SELECT DISTINCT ON (applicant_id)
             id, applicant_id AS "applicantId", version, status::text AS status, batch_id AS "batchId",
             chunk_no AS "chunkNo", object_key AS "objectKey", end_reason AS "endReason"
        FROM admit_cards
       WHERE applicant_id > ${after}::uuid
       ORDER BY applicant_id, version DESC
       LIMIT 10000`;
    if (page.length === 0) break;
    await cache.writeMany(page.map(toRecord));
    total += page.length;
    after = page[page.length - 1].applicantId;
  }
  return total;
}
