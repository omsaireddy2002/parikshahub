import { createHash } from 'node:crypto';

/**
 * Merit order (the brief's Merit facts), as a pure function:
 *
 *   1. normalised marks, highest first
 *   2. fewer wrong answers first
 *   3. earlier date of birth first (the older candidate)
 *   4. roll number, ascending: a final tie-break so the order is total and
 *      deterministic (decision DR21; the brief stops at date of birth)
 *
 * Because roll numbers are unique, no two candidates ever share a rank:
 * rank = position in this order, 1..N.
 */

export interface MeritInput {
  applicantId: string;
  rollNumber: string;
  name: string;
  dateOfBirth: string; // YYYY-MM-DD (sorts as text)
  shift: number;
  rawQuarters: number;
  normalisedHundredths: number;
  wrong: number;
}

export interface MeritRow extends MeritInput {
  rank: number;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function meritOrder(a: MeritInput, b: MeritInput): number {
  return (
    b.normalisedHundredths - a.normalisedHundredths ||
    a.wrong - b.wrong ||
    cmp(a.dateOfBirth, b.dateOfBirth) ||
    cmp(a.rollNumber, b.rollNumber)
  );
}

export function rankCandidates(inputs: readonly MeritInput[]): MeritRow[] {
  return [...inputs].sort(meritOrder).map((c, i) => ({ ...c, rank: i + 1 }));
}

/** One canonical line per row, so the same rows always hash the same. */
export function canonicalLine(r: MeritRow): string {
  return `${r.rank}|${r.applicantId}|${r.rollNumber}|${r.name}|${r.dateOfBirth}|${r.shift}|${r.rawQuarters}|${r.normalisedHundredths}|${r.wrong}`;
}

/** sha256 over the rows in rank order: stored with a revision, re-checked later to prove nothing changed. */
export function rowsSha256(rows: readonly MeritRow[]): string {
  const h = createHash('sha256');
  for (const r of [...rows].sort((a, b) => a.rank - b.rank)) h.update(canonicalLine(r) + '\n');
  return h.digest('hex');
}
