import type Redis from 'ioredis';
import type { Db } from './db';
import { rowsSha256, type MeritRow } from './merit';
import { desiredPointer, POINTER_KEY, revKey } from './read-model';

export interface InvariantCheck {
  name: string;
  passed: boolean;
  violations: unknown[];
}

/**
 * Invariants 6 and 7 from results' own records (GET /internal/invariants).
 *  6: every revision that can be served was scheduled with scoring's readiness
 *     all green for exactly its normalisation version; the pointer carries
 *     the same minutes as the database (so nobody sees anything early).
 *  7: revisions are numbered 1..n with a reason, and every built revision's
 *     rows still hash to the checksum taken when it was built (nothing was
 *     changed in place).
 */
export async function checkResultsInvariants(db: Db, redis: Redis): Promise<InvariantCheck[]> {
  const check = (name: string, violations: unknown[]): InvariantCheck => ({ name, passed: violations.length === 0, violations });
  const revisions = await db.resultRevision.findMany({ orderBy: { revisionNo: 'asc' } });
  if (revisions.length === 0) return [{ name: 'info: nothing scheduled for publication yet', passed: true, violations: [] }];

  const servable = revisions.filter((r) => ['BUILT', 'LIVE', 'SUPERSEDED'].includes(r.status));
  const notReady = servable
    .filter((r) => {
      const rd = r.readiness as { ready?: boolean; normalisationVersionId?: string; blockers?: string[] };
      return rd.ready !== true || rd.normalisationVersionId !== r.normalisationVersionId || (rd.blockers?.length ?? 0) > 0;
    })
    .map((r) => ({ revisionNo: r.revisionNo, readiness: r.readiness }));

  const numbering = revisions.filter((r, i) => r.revisionNo !== i + 1).map((r) => r.revisionNo);
  const noReason = revisions.filter((r) => r.revisionNo > 1 && r.reason.trim().length < 5).map((r) => r.revisionNo);

  const tampered: unknown[] = [];
  for (const r of servable) {
    const rows = await db.$queryRaw<MeritRow[]>`
      SELECT applicant_id::text AS "applicantId", roll_number AS "rollNumber", name, to_char(date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth",
             shift, raw_quarters AS "rawQuarters", normalised_hundredths AS "normalisedHundredths", wrong, rank
        FROM result_rows WHERE revision_id = ${r.id}::uuid`;
    const sha = rowsSha256(rows);
    if (rows.length !== r.rowCount || sha !== r.rowsSha256) tampered.push({ revisionNo: r.revisionNo, rows: rows.length, expectedRows: r.rowCount, shaMatches: sha === r.rowsSha256 });
  }

  // The served pointer must match the database (same revisions, same minutes).
  const want = await desiredPointer(db);
  const have = await redis.get(POINTER_KEY).catch(() => null);
  const pointerMismatch = want && have && have !== JSON.stringify(want) ? [{ want, have: JSON.parse(have) }] : [];
  const loaded = want ? await redis.hlen(revKey(want.current.revisionId)).catch(() => -1) : 0;

  return [
    check('I6 every servable revision was scheduled with scoring readiness all green for its own normalisation version', notReady),
    check('I6 the served pointer carries the same revisions and announced minutes as the database', pointerMismatch),
    check('I7 revisions are numbered 1, 2, 3 ... without gaps', numbering),
    check('I7 every correction (revision 2 onwards) has a reason', noReason),
    check('I7 no published row was changed: every revision still matches the checksum taken when it was built', tampered),
    {
      name: `info: ${revisions.length} revision(s); current read model holds ${loaded} of ${want?.current ? revisions.find((r) => r.id === want.current.revisionId)?.rowCount : 0} rows`,
      passed: true,
      violations: [],
    },
  ];
}
