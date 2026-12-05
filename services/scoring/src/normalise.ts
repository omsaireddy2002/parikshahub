/**
 * Normalisation (the brief's formula), as a pure function:
 *
 *   normalised = (raw - shift mean) / shift SD * overall SD + overall mean
 *
 * Decisions (DR18 in docs/solution.md; confirmed by Algohire, 5 Dec 2026):
 *  - raw marks are quarters / 4 (exact);
 *  - SD is the POPULATION standard deviation (divide by n), over the candidates
 *    actually scored; "overall" means all scored candidates of all shifts;
 *  - computed in double precision, then rounded to 2 decimals HALF AWAY FROM
 *    ZERO, with a 1e-9 tolerance so that values that are exactly .xx5 in
 *    decimal but stored as .xx4999999 in binary still round up;
 *  - a shift whose SD is 0 (everyone has the same raw mark) gets the overall
 *    mean, since the formula would divide by zero.
 * The result is stored as an integer number of hundredths.
 */

export interface MarkInput {
  applicantId: string;
  shift: number;
  quarters: number;
}

export interface ShiftStat {
  shift: number;
  n: number;
  mean: number;
  sd: number;
}

export interface NormalisationResult {
  shiftStats: ShiftStat[];
  overall: { n: number; mean: number; sd: number };
  marks: { applicantId: string; shift: number; quarters: number; normalisedHundredths: number }[];
}

export function meanAndPopulationSd(values: number[]): { mean: number; sd: number } {
  const n = values.length;
  if (n === 0) return { mean: 0, sd: 0 };
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / n;
  let sq = 0;
  for (const v of values) sq += (v - mean) * (v - mean);
  return { mean, sd: Math.sqrt(sq / n) };
}

/** Round to hundredths, half away from zero, returning an integer number of hundredths. */
export function toHundredthsHalfAwayFromZero(x: number): number {
  const scaled = Math.abs(x) * 100;
  const rounded = Math.floor(scaled + 0.5 + 1e-9);
  return x < 0 && rounded !== 0 ? -rounded : rounded; // never -0
}

export function normalise(inputs: MarkInput[]): NormalisationResult {
  // Sort so the floating-point sums are computed in the same order every time.
  const sorted = [...inputs].sort((a, b) => a.shift - b.shift || (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0));
  const raw = (m: MarkInput) => m.quarters / 4;

  const shifts = [...new Set(sorted.map((m) => m.shift))].sort((a, b) => a - b);
  const shiftStats: ShiftStat[] = shifts.map((shift) => {
    const values = sorted.filter((m) => m.shift === shift).map(raw);
    return { shift, n: values.length, ...meanAndPopulationSd(values) };
  });
  const overallStats = meanAndPopulationSd(sorted.map(raw));
  const byShift = new Map(shiftStats.map((s) => [s.shift, s]));

  const marks = sorted.map((m) => {
    const s = byShift.get(m.shift)!;
    const value = s.sd === 0 ? overallStats.mean : ((raw(m) - s.mean) / s.sd) * overallStats.sd + overallStats.mean;
    return { applicantId: m.applicantId, shift: m.shift, quarters: m.quarters, normalisedHundredths: toHundredthsHalfAwayFromZero(value) };
  });
  return { shiftStats, overall: { n: sorted.length, ...overallStats }, marks };
}
