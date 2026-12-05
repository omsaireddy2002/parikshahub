import type Redis from 'ioredis';
import { EVENT_TYPES, Rng, createEvent, logger, uuidFromRng, writeOutboxMany, type CandidatesRegisteredV1 } from '@pariksha/shared';
import type { Db } from '../db';
import { DISTRICTS } from '../applications';
import { PLACEHOLDER_PHOTO_COUNT, placeholderPhotoKey } from '../admit-cards/storage';

/**
 * DEMO AND SCALE DATA ONLY (dev route, ENABLE_DEV_ROUTES=true).
 *
 * Creates the 30 districts, the exam centres, and N applicants who are
 * already ELIGIBLE, written in bulk straight into the allocation database.
 * This deliberately bypasses the real application -> payment -> FeeSettled
 * flow, which would take hours at 9 lakh applicants. Generated applicants are
 * marked source = 'GENERATED' and have no fee record in payments.
 *
 * Everything comes from the seed, including applicant ids, so the same seed
 * and size always produce exactly the same data.
 */

export interface GenerateOptions {
  seed: number;
  applicants: number;
  centres?: number; // default 450
  /** Delete previously generated applicants and deactivate the active run first. */
  reset?: boolean;
  /**
   * With reset: the Redis client whose admit card read model must be cleared.
   * Reset deletes cards and the same seeded applicants come back with new
   * version-1 cards, so cached "v1 GENERATED" entries would otherwise point at
   * PDFs of cards that no longer exist. (Outside this dev reset, cards are
   * never deleted and versions only go up, so the cache cannot go stale.)
   */
  redis?: Redis;
}

const DISTRICT_NAMES = [
  'Saptagiri Nagar', 'Kondapalli', 'Godavari Tir', 'Nallamala', 'Srikalahasti', 'Tungabhadra', 'Penna', 'Vamsadhara',
  'Krishna Vihar', 'Seshachalam', 'Horsley Hills', 'Araku', 'Lepakshi', 'Gandikota', 'Belum', 'Kolleru', 'Pulicat',
  'Simhachalam', 'Ahobilam', 'Mahanandi', 'Bhavani', 'Kailasagiri', 'Rushikonda', 'Undavalli', 'Amaravati Puram',
  'Chandragiri', 'Talakona', 'Papikondalu', 'Mantralayam', 'Yaganti',
];

const INSERT_CHUNK = 10_000;
const BASE_TIME = Date.parse('2026-10-01T00:00:00.000Z');
const APPLICATION_WINDOW_MS = 30 * 24 * 60 * 60_000;

export async function generateAllocationData(db: Db, opts: GenerateOptions) {
  const started = Date.now();
  const centreCount = opts.centres ?? 450;
  const rng = new Rng(opts.seed);

  // ---- districts and centres (upserted, so running twice is safe) ----
  await db.$executeRaw`
    INSERT INTO districts (code, name)
    SELECT * FROM unnest(${DISTRICTS}::text[], ${DISTRICT_NAMES}::text[])
    ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name`;

  const centres = Array.from({ length: centreCount }, (_, i) => {
    const seats = rng.int(20, 120) * 10; // 200..1,200
    const groundFloorSeats = Math.max(20, Math.round(seats * (0.08 + rng.next() * 0.07))); // 8-15%
    const scribeSlots = Math.max(2, Math.round(groundFloorSeats * 0.2));
    return {
      id: `C${String(i + 1).padStart(3, '0')}`,
      districtCode: DISTRICTS[i % DISTRICTS.length],
      seats,
      groundFloorSeats,
      scribeSlots,
    };
  });

  // ---- applicants ----
  // Some districts are far more popular than others (cities), so preference 1
  // overflows in a few districts at full scale: that is what exercises
  // preferences 2 and 3 and the outside-preference fallback.
  const popularity = rng.sample(DISTRICTS, DISTRICTS.length).map((code, rank) => ({ code, weight: 1 / Math.pow(rank + 1, 0.7) }));
  const pickWeighted = (pool: { code: string; weight: number }[]) => {
    const total = pool.reduce((n, p) => n + p.weight, 0);
    let x = rng.next() * total;
    for (const p of pool) {
      x -= p.weight;
      if (x <= 0) return p;
    }
    return pool[pool.length - 1];
  };

  await db.$transaction(
    async (tx) => {
      if (opts.reset) {
        // Dev reset: generated applicants and everything issued to them.
        await tx.$executeRaw`DELETE FROM admit_cards WHERE applicant_id IN (SELECT id FROM applications WHERE source = 'GENERATED')`;
        await tx.$executeRaw`DELETE FROM photo_changes WHERE applicant_id IN (SELECT id FROM applications WHERE source = 'GENERATED')`;
        await tx.$executeRaw`DELETE FROM applications WHERE source = 'GENERATED'`;
        // Allocation history goes too (it referred to the deleted applicants), and centres beyond
        // the requested count are removed, so a smaller exam really has fewer centres.
        await tx.$executeRaw`DELETE FROM seat_moves`;
        await tx.$executeRaw`DELETE FROM centre_cancellations`;
        await tx.$executeRaw`DELETE FROM seat_allocations`;
        await tx.$executeRaw`DELETE FROM admit_card_batches`;
        await tx.$executeRaw`DELETE FROM allocation_runs`;
        await tx.$executeRaw`DELETE FROM centre_shifts WHERE NOT (centre_id = ANY(${centres.map((x) => x.id)}::text[]))`;
        await tx.$executeRaw`DELETE FROM centres WHERE NOT (id = ANY(${centres.map((x) => x.id)}::text[]))`;
      }
      // Any data change invalidates the current allocation; a new run is needed.
      await tx.allocationRun.updateMany({ where: { active: true }, data: { active: false } });

      await tx.$executeRaw`
        INSERT INTO centres (id, district_code, name)
        SELECT id, d, 'Exam Centre ' || id FROM unnest(${centres.map((c) => c.id)}::text[], ${centres.map((c) => c.districtCode)}::text[]) AS t(id, d)
        ON CONFLICT (id) DO UPDATE SET district_code = EXCLUDED.district_code`;
      for (const shift of [1, 2, 3]) {
        await tx.$executeRaw`
          INSERT INTO centre_shifts (centre_id, shift, seats, ground_floor_seats, scribe_slots)
          SELECT id, ${shift}::int, s, g, w
            FROM unnest(${centres.map((c) => c.id)}::text[], ${centres.map((c) => c.seats)}::int[],
                        ${centres.map((c) => c.groundFloorSeats)}::int[], ${centres.map((c) => c.scribeSlots)}::int[]) AS t(id, s, g, w)
          ON CONFLICT (centre_id, shift) DO UPDATE
            SET seats = EXCLUDED.seats, ground_floor_seats = EXCLUDED.ground_floor_seats, scribe_slots = EXCLUDED.scribe_slots,
                cancelled_at = NULL, cancel_reason = NULL`;
      }

      for (let start = 0; start < opts.applicants; start += INSERT_CHUNK) {
        const n = Math.min(INSERT_CHUNK, opts.applicants - start);
        const rows = Array.from({ length: n }, (_, k) => {
          const i = start + k;
          const first = pickWeighted(popularity);
          const second = pickWeighted(popularity.filter((p) => p !== first));
          const third = pickWeighted(popularity.filter((p) => p !== first && p !== second));
          const groundFloor = rng.chance(0.025);
          const appliedAt = new Date(BASE_TIME + rng.int(0, APPLICATION_WINDOW_MS / 1000) * 1000);
          const waiver = rng.chance(0.2);
          return {
            id: uuidFromRng(rng),
            key: `gen-${opts.seed}-${i}`,
            name: `Candidate ${opts.seed}-${i}`,
            dob: `${rng.int(1985, 2004)}-${String(rng.int(1, 12)).padStart(2, '0')}-${String(rng.int(1, 28)).padStart(2, '0')}`,
            prefs: `{${first.code},${second.code},${third.code}}`,
            // One of the shared placeholder photos (uploaded at service start; never a real face).
            photoKey: placeholderPhotoKey(rng.int(0, PLACEHOLDER_PHOTO_COUNT - 1)),
            groundFloor,
            scribe: groundFloor && rng.chance(0.25),
            waiver,
            appliedAt,
          };
        });
        const inserted = await tx.$queryRaw<{ id: string; roll_number: string; name: string; dob: string }[]>`
          INSERT INTO applications
            (id, idempotency_key, name, date_of_birth, photo_key, district_prefs, needs_ground_floor, needs_scribe,
             fee_waiver, applied_at, status, fee_status, fee_settled_at, source, updated_at)
          SELECT id, k, nm, dob::date, ph, prefs::text[], g, s,
                 w, at, 'ELIGIBLE', CASE WHEN w THEN 'WAIVED' ELSE 'PAID' END, at + interval '1 hour', 'GENERATED', now()
            FROM unnest(
              ${rows.map((r) => r.id)}::uuid[], ${rows.map((r) => r.key)}::text[], ${rows.map((r) => r.name)}::text[],
              ${rows.map((r) => r.dob)}::text[], ${rows.map((r) => r.photoKey)}::text[], ${rows.map((r) => r.prefs)}::text[], ${rows.map((r) => r.groundFloor)}::boolean[],
              ${rows.map((r) => r.scribe)}::boolean[], ${rows.map((r) => r.waiver)}::boolean[], ${rows.map((r) => r.appliedAt)}::timestamp[]
            ) AS t(id, k, nm, dob, ph, prefs, g, s, w, at)
          ON CONFLICT (idempotency_key) DO NOTHING
          RETURNING id::text, roll_number, name, to_char(date_of_birth, 'YYYY-MM-DD') AS dob`;
        // Results needs names, dates of birth and roll numbers (it never reads this database).
        const events = [];
        for (let i = 0; i < inserted.length; i += 1000) {
          const payload: CandidatesRegisteredV1 = {
            candidates: inserted.slice(i, i + 1000).map((r) => ({ applicantId: r.id, rollNumber: r.roll_number, name: r.name, dateOfBirth: r.dob })),
          };
          events.push(createEvent({ type: EVENT_TYPES.CandidatesRegistered, version: 1, producer: 'allocation', payload }));
        }
        await writeOutboxMany(tx, events);
      }
    },
    { timeout: 20 * 60_000 },
  );

  if (opts.reset && opts.redis) await clearAdmitCardCache(opts.redis);
  await db.$executeRawUnsafe('ANALYZE applications');

  const capacity = centres.reduce((n, c) => n + c.seats, 0) * 3;
  const summary = { seed: opts.seed, applicants: opts.applicants, centres: centreCount, totalSeats: capacity, ms: Date.now() - started };
  logger.info('allocation demo data generated', summary);
  return summary;
}

/** Delete every admitcard:* key (status records and progress), 1,000 at a time. */
async function clearAdmitCardCache(redis: Redis): Promise<number> {
  let cursor = '0';
  let deleted = 0;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'admitcard:*', 'COUNT', 1000);
    if (keys.length > 0) deleted += await redis.unlink(...keys);
    cursor = next;
  } while (cursor !== '0');
  return deleted;
}
