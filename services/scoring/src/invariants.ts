import type { Db } from './db';
import type { SheetStorage } from './storage';

export interface InvariantCheck {
  name: string;
  passed: boolean;
  violations: unknown[];
}

/**
 * Invariants 4 and 5 (and the parts of 6 that scoring owns), from scoring's
 * own records. GET /internal/invariants; ?checkObjects=true also HEADs every
 * sheet image in object storage.
 */
export async function checkScoringInvariants(db: Db, storage: SheetStorage, opts: { checkObjects?: boolean } = {}): Promise<InvariantCheck[]> {
  const check = (name: string, violations: unknown[]): InvariantCheck => ({ name, passed: violations.length === 0, violations });

  const [unscored, scoredUnscorable, twiceSameKey, scoreImageMismatch, missingKey, normalisedStale, pending, review, conflicts] = await Promise.all([
    // Every SCORABLE sheet has a score for its shift's latest key (once the shift has a key).
    db.$queryRaw<unknown[]>`
      SELECT s.sheet_id, s.shift FROM sheets s
        JOIN LATERAL (SELECT id FROM answer_key_versions k WHERE k.shift = s.shift ORDER BY version DESC LIMIT 1) k ON true
       WHERE s.status = 'SCORABLE'
         AND NOT EXISTS (SELECT 1 FROM scores x WHERE x.sheet_id = s.sheet_id AND x.key_version_id = k.id)
       LIMIT 20`,
    // No REVIEW or CORRUPT sheet ever has a score.
    db.$queryRaw<unknown[]>`
      SELECT DISTINCT s.sheet_id, s.status::text FROM sheets s JOIN scores x ON x.sheet_id = s.sheet_id
       WHERE s.status IN ('REVIEW', 'CORRUPT', 'RECEIVED') LIMIT 20`,
    db.$queryRaw<unknown[]>`
      SELECT sheet_id, key_version_id::text, count(*)::int FROM scores GROUP BY sheet_id, key_version_id HAVING count(*) > 1 LIMIT 20`,
    // Invariant 5: every mark traces to its sheet image and key version.
    db.$queryRaw<unknown[]>`
      SELECT x.id::text, x.sheet_id FROM scores x LEFT JOIN sheets s ON s.sheet_id = x.sheet_id
       WHERE s.sheet_id IS NULL OR s.image_key <> x.image_key OR s.applicant_id IS DISTINCT FROM x.applicant_id LIMIT 20`,
    db.$queryRaw<unknown[]>`
      SELECT x.id::text, x.key_version_id::text FROM scores x LEFT JOIN answer_key_versions k ON k.id = x.key_version_id
       WHERE k.id IS NULL LIMIT 20`,
    // Every normalised mark points at a score of the key version its normalisation says it used.
    db.$queryRaw<unknown[]>`
      SELECT m.applicant_id::text, m.normalisation_version_id::text FROM normalised_marks m
        JOIN normalisation_versions v ON v.id = m.normalisation_version_id
        LEFT JOIN scores x ON x.id = m.score_id
       WHERE x.id IS NULL OR x.key_version_id::text <> (v.key_version_ids ->> m.shift::text) OR x.quarters <> m.raw_quarters
       LIMIT 20`,
    db.sheet.count({ where: { status: 'RECEIVED' } }),
    db.sheet.count({ where: { status: 'REVIEW' } }),
    db.sheetConflict.count(),
  ]);

  const checks: InvariantCheck[] = [
    check('I4 every scorable sheet is scored against its shift\'s latest key', unscored),
    check('I4 no sheet in REVIEW, CORRUPT or not yet ingested has a score', scoredUnscorable),
    check('I4 no sheet scored twice against the same key', twiceSameKey),
    check('I5 every score traces to its sheet, image and candidate', scoreImageMismatch),
    check('I5 every score traces to an existing key version', missingKey),
    check('I5 every normalised mark traces to the score and key version its normalisation used', normalisedStale),
    { name: `info: ${pending} sheet(s) waiting for ingestion, ${review} in review, ${conflicts} conflict(s) flagged`, passed: true, violations: [] },
  ];

  if (opts.checkObjects) {
    const keys = await db.sheet.findMany({ select: { imageKey: true }, distinct: ['imageKey'] });
    const missing: string[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: 32 }, async () => {
        while (next < keys.length) {
          const k = keys[next++].imageKey;
          if (!(await storage.exists(k))) missing.push(k);
        }
      }),
    );
    checks.push(check(`I4 every stored sheet's image exists in object storage (${keys.length} checked)`, missing.slice(0, 20)));
  }
  return checks;
}
