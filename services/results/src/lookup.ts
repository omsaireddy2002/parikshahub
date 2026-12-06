import type Redis from 'ioredis';
import { now } from '@pariksha/shared';
import type { Db } from './db';
import { readLine, readPointer, visibleEntry, type Line, type PointerEntry } from './read-model';

/**
 * Candidate result lookup (Scenario 12, invariant 10).
 *
 * Identity on result day: roll number + date of birth (decision DR23; role
 * logins come later). A wrong date of birth and an unknown roll number get the
 * SAME answer, so a lookup reveals nothing about anyone else.
 *
 * Path: pointer (cached 1 s) -> visible revision by the clock -> one HGET.
 * If Redis is unavailable, the same decision is made from the results
 * database. Scoring is never involved.
 */

export type LookupResult =
  | { kind: 'not_published'; announcedAt: string | null }
  | { kind: 'not_found' }
  | { kind: 'found'; body: Record<string, unknown> };

const ROLL = /^R\d{9}$/;
const DOB = /^\d{4}-\d{2}-\d{2}$/;

export function validLookupInput(rollNumber: unknown, dateOfBirth: unknown): rollNumber is string {
  return typeof rollNumber === 'string' && ROLL.test(rollNumber) && typeof dateOfBirth === 'string' && DOB.test(dateOfBirth);
}

function present(entry: PointerEntry, rollNumber: string, line: Line, previous: Line | null, total: number | null) {
  const changed = previous !== null && (previous.h !== line.h || previous.k !== line.k || previous.q !== line.q);
  return {
    published: true,
    revisionNo: entry.revisionNo,
    liveSince: entry.liveFrom,
    rollNumber,
    name: line.n,
    shift: line.s,
    rawMarks: line.q / 4,
    normalisedMarks: line.h / 100,
    wrongAnswers: line.w,
    rank: line.k,
    totalCandidates: total,
    // Invariant 7: a correction is never silent. Show that this candidate's result changed and where to see why.
    changedInThisRevision: changed,
    changes: entry.revisionNo > 1 ? { previousRevisionNo: entry.revisionNo - 1, url: '/results/changes' } : null,
  };
}

export async function lookupFromRedis(redis: Redis, rollNumber: string, dateOfBirth: string): Promise<LookupResult> {
  const pointer = await readPointer(redis);
  const entry = visibleEntry(pointer);
  if (!entry) return { kind: 'not_published', announcedAt: pointer?.current.liveFrom ?? null };
  const line = await readLine(redis, entry.revisionId, rollNumber);
  if (!line || line.d !== dateOfBirth) return { kind: 'not_found' };
  const prevEntry = pointer && entry === pointer.current ? pointer.previous : null;
  const previous = prevEntry && entry.revisionNo > 1 ? await readLine(redis, prevEntry.revisionId, rollNumber) : null;
  return { kind: 'found', body: present(entry, rollNumber, line, previous, null) };
}

/** The same lookup straight from the results database (Redis down, or forced for the load comparison). */
export async function lookupFromDb(db: Db, rollNumber: string, dateOfBirth: string): Promise<LookupResult> {
  const visible = await db.resultRevision.findMany({
    where: { status: { in: ['BUILT', 'LIVE', 'SUPERSEDED'] }, liveFrom: { lte: now() } },
    orderBy: { revisionNo: 'desc' },
    take: 2,
  });
  if (visible.length === 0) {
    const upcoming = await db.resultRevision.findFirst({ where: { status: { in: ['BUILT', 'BUILDING'] } }, orderBy: { revisionNo: 'asc' } });
    return { kind: 'not_published', announcedAt: upcoming?.liveFrom.toISOString() ?? null };
  }
  const [cur, prev] = visible;
  const row = await db.resultRow.findUnique({ where: { revisionId_rollNumber: { revisionId: cur.id, rollNumber } } });
  if (!row || row.dateOfBirth.toISOString().slice(0, 10) !== dateOfBirth) return { kind: 'not_found' };
  const toLine = (r: NonNullable<typeof row>): Line => ({ a: r.applicantId, n: r.name, d: r.dateOfBirth.toISOString().slice(0, 10), s: r.shift, q: r.rawQuarters, h: r.normalisedHundredths, w: r.wrong, k: r.rank });
  const prevRow = prev ? await db.resultRow.findUnique({ where: { revisionId_rollNumber: { revisionId: prev.id, rollNumber } } }) : null;
  const entry: PointerEntry = { revisionId: cur.id, revisionNo: cur.revisionNo, liveFrom: cur.liveFrom.toISOString() };
  return { kind: 'found', body: present(entry, rollNumber, toLine(row), prevRow ? toLine(prevRow) : null, cur.rowCount) };
}

/**
 * "What changed in my result, and why?" Every revision that is already
 * visible, with this candidate's line in each and the revision's reason. The
 * per-question explanation of marks lives in scoring's marks-changes view.
 */
export async function candidateChanges(db: Db, rollNumber: string, dateOfBirth: string) {
  const revisions = await db.resultRevision.findMany({
    where: { status: { in: ['BUILT', 'LIVE', 'SUPERSEDED'] }, liveFrom: { lte: now() } },
    orderBy: { revisionNo: 'asc' },
  });
  if (revisions.length === 0) return null;
  const rows = await db.resultRow.findMany({ where: { rollNumber, revisionId: { in: revisions.map((r) => r.id) } } });
  const latest = rows.find((r) => r.revisionId === revisions[revisions.length - 1].id);
  if (!latest || latest.dateOfBirth.toISOString().slice(0, 10) !== dateOfBirth) return null;
  // Which normalisation version and answer key each revision was built from (from the
  // snapshot it was built from), so "what changed" is explained from what was PUBLISHED,
  // not from whatever scoring holds now.
  const snapshots = await db.normalisationSnapshot.findMany({
    where: { normalisationVersionId: { in: [...new Set(revisions.map((r) => r.normalisationVersionId))] } },
    select: { normalisationVersionId: true, version: true, keyVersionIds: true },
  });
  const snap = new Map(snapshots.map((s) => [s.normalisationVersionId, s]));
  return {
    rollNumber,
    applicantId: latest.applicantId,
    revisions: revisions.map((rev) => {
      const r = rows.find((x) => x.revisionId === rev.id);
      const s = snap.get(rev.normalisationVersionId);
      const keys = (s?.keyVersionIds ?? {}) as Record<string, string>;
      return {
        revisionNo: rev.revisionNo,
        reason: rev.reason,
        liveFrom: rev.liveFrom.toISOString(),
        normalisationVersionId: rev.normalisationVersionId,
        normalisationVersion: s?.version ?? null,
        // The answer key version used for this candidate's shift in this revision.
        keyVersionId: r ? (keys[String(r.shift)] ?? null) : null,
        result: r ? { rawMarks: r.rawQuarters / 4, normalisedMarks: r.normalisedHundredths / 100, rank: r.rank, wrongAnswers: r.wrong } : null,
      };
    }),
    whyMarksChanged: `/candidates/${latest.applicantId}/marks-changes (scoring service)`,
  };
}
