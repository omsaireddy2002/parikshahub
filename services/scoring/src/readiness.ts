import type { Db } from './db';
import { latestKey } from './keys';

/**
 * Is a normalisation version fit to be PUBLISHED? (invariant 6)
 * Results calls this (GET /internal/readiness) before scheduling a
 * publication or a new revision, and records the answer in the publication.
 *
 * Blockers:
 *  - a shift's key is not FINAL, or the version did not use the shift's latest key;
 *  - sheets still in REVIEW, still being ingested (RECEIVED), or CORRUPT
 *    (a corrupt scan is a candidate whose answers we do not have yet);
 *  - open barcode conflicts (the same sheet id with two contents);
 *  - the version does not contain exactly one mark per scorable sheet.
 */
export async function publicationReadiness(db: Db, normalisationVersionId: string) {
  const version = await db.normalisationVersion.findUnique({ where: { id: normalisationVersionId } });
  if (!version) return null;
  const used = version.keyVersionIds as Record<string, string>;
  const blockers: string[] = [];

  const shifts = (await db.$queryRaw<{ shift: number }[]>`SELECT DISTINCT shift FROM sheets WHERE shift IS NOT NULL ORDER BY shift`).map((r) => r.shift);
  const keys = [];
  for (const shift of shifts) {
    const latest = await latestKey(db, shift);
    const usedId = used[String(shift)] ?? null;
    keys.push({ shift, usedKeyVersionId: usedId, latestKeyVersionId: latest?.id ?? null, latestVersion: latest?.version ?? null, status: latest?.status ?? null });
    if (!latest) blockers.push(`shift ${shift}: no answer key`);
    else if (latest.status !== 'FINAL') blockers.push(`shift ${shift}: key version ${latest.version} is ${latest.status}, not FINAL`);
    if (latest && usedId !== latest.id) blockers.push(`shift ${shift}: normalisation used an older key than the latest (version ${latest.version})`);
  }

  const byStatus = Object.fromEntries((await db.sheet.groupBy({ by: ['status'], _count: true })).map((r) => [r.status, r._count]));
  const sheets = { SCORABLE: byStatus.SCORABLE ?? 0, REVIEW: byStatus.REVIEW ?? 0, RECEIVED: byStatus.RECEIVED ?? 0, CORRUPT: byStatus.CORRUPT ?? 0 };
  if (sheets.REVIEW > 0) blockers.push(`${sheets.REVIEW} sheet(s) waiting for human review`);
  if (sheets.RECEIVED > 0) blockers.push(`${sheets.RECEIVED} sheet(s) not yet ingested`);
  if (sheets.CORRUPT > 0) blockers.push(`${sheets.CORRUPT} sheet(s) with a corrupt image need a rescan`);
  const conflicts = await db.sheetConflict.count();
  if (conflicts > 0) blockers.push(`${conflicts} barcode conflict(s) not resolved`);

  const normalised = await db.normalisedMark.count({ where: { normalisationVersionId } });
  if (normalised !== sheets.SCORABLE) blockers.push(`normalisation covers ${normalised} candidates but ${sheets.SCORABLE} sheets are scorable`);

  return {
    normalisationVersionId,
    version: version.version,
    keyVersionIds: used,
    keys,
    sheets,
    conflicts,
    normalisedCandidates: normalised,
    ready: blockers.length === 0,
    blockers,
    checkedAt: new Date().toISOString(),
  };
}
