import { describe, expect, it } from 'vitest';
import { meanAndPopulationSd, normalise, toHundredthsHalfAwayFromZero } from '../src/normalise';
import { recomputeNormalisation } from '../../../scenarios/src/scenarios/scoring-common';

/**
 * Normalisation against a hand-calculated example.
 *
 * Shift 1 raw marks: 10, 20, 30   mean 20, population SD sqrt(200/3) = 8.164966
 * Shift 2 raw marks: 40, 60       mean 50, population SD 10
 * Overall (all five): mean 32, population SD sqrt(1480/5) = sqrt(296) = 17.204651
 *
 * normalised = (raw - shift mean) / shift SD * 17.204651 + 32
 *   shift 1, raw 10: (10-20)/8.164966*17.204651+32 = -21.071308+32 = 10.928692 -> 10.93
 *   shift 1, raw 20: 32.00
 *   shift 1, raw 30: 53.071308 -> 53.07
 *   shift 2, raw 40: -1*17.204651+32 = 14.795349 -> 14.80
 *   shift 2, raw 60: 49.204651 -> 49.20
 */
describe('normalisation', () => {
  const marks = [
    { applicantId: 'a1', shift: 1, quarters: 40 },
    { applicantId: 'a2', shift: 1, quarters: 80 },
    { applicantId: 'a3', shift: 1, quarters: 120 },
    { applicantId: 'b1', shift: 2, quarters: 160 },
    { applicantId: 'b2', shift: 2, quarters: 240 },
  ];

  it('matches the hand calculation', () => {
    const r = normalise(marks);
    expect(r.shiftStats[0]).toMatchObject({ shift: 1, n: 3, mean: 20 });
    expect(r.shiftStats[0].sd).toBeCloseTo(Math.sqrt(200 / 3), 12);
    expect(r.shiftStats[1]).toMatchObject({ shift: 2, n: 2, mean: 50, sd: 10 });
    expect(r.overall.mean).toBe(32);
    expect(r.overall.sd).toBeCloseTo(Math.sqrt(296), 12);
    expect(Object.fromEntries(r.marks.map((m) => [m.applicantId, m.normalisedHundredths]))).toEqual({
      a1: 1093,
      a2: 3200,
      a3: 5307,
      b1: 1480,
      b2: 4920,
    });
  });

  it('uses the population SD (divide by n, not n - 1)', () => {
    expect(meanAndPopulationSd([2, 4, 4, 4, 5, 5, 7, 9])).toEqual({ mean: 5, sd: 2 });
  });

  it('rounds half away from zero, including values that binary floating point stores just below .5', () => {
    expect(toHundredthsHalfAwayFromZero(1.005)).toBe(101); // 1.005 is 1.00499999... in binary
    expect(toHundredthsHalfAwayFromZero(2.675)).toBe(268);
    expect(toHundredthsHalfAwayFromZero(-1.005)).toBe(-101); // away from zero, not up
    expect(toHundredthsHalfAwayFromZero(1.004)).toBe(100);
    expect(toHundredthsHalfAwayFromZero(-0.004)).toBe(0); // no negative zero
  });

  it('gives the overall mean when a shift has no spread (SD 0), instead of dividing by zero', () => {
    const r = normalise([
      { applicantId: 'a', shift: 1, quarters: 100 },
      { applicantId: 'b', shift: 1, quarters: 100 },
      { applicantId: 'c', shift: 2, quarters: 0 },
      { applicantId: 'd', shift: 2, quarters: 200 },
    ]);
    expect(r.marks.find((m) => m.applicantId === 'a')!.normalisedHundredths).toBe(2500); // overall mean 25
  });

  /**
   * Confirmed by Algohire, 5 Dec 2026: population SD for shift and overall, over candidates who
   * appeared and were scored; full precision throughout; only the final mark rounded to 2 decimals,
   * half away from zero.
   *
   * Example 1 (negative marks). Shift 1 raw: -2, 0, 2 (mean 0, SD sqrt(8/3) = 1.6329932).
   * Shift 2 raw: 1, 3 (mean 2, SD 1). Overall: mean 4/5 = 0.8,
   * variance (2.8² + 0.8² + 1.2² + 0.2² + 2.2²)/5 = 14.8/5 = 2.96, SD 1.7204651.
   *   shift 1, raw -2: -2/1.6329932 × 1.7204651 + 0.8 = -2.1071308 + 0.8 = -1.3071308 -> -1.31
   *   shift 1, raw  0: 0.80;  raw 2: 2.9071308 -> 2.91
   *   shift 2, raw  1: -1.7204651 + 0.8 = -0.9204651 -> -0.92;  raw 3: 2.5204651 -> 2.52
   *
   * Example 2 (an exact .xx5, negative). Shift 1: 98 candidates at raw -2.5 and one at 0;
   * shift 2: one candidate at raw 10.5. Overall mean = (-245 + 0 + 10.5)/100 = -2.345 exactly.
   * Shift 2 has SD 0, so its candidate gets the overall mean: -2.345 -> -2.35 (away from zero).
   * Shift 1: mean -245/99 = -2.4747475, SD sqrt((98 × 0.0252525² + 2.4747475²)/99) = 0.2499872;
   * overall SD sqrt((98 × 0.155² + 2.345² + 12.845²)/100) = sqrt(1.728475) = 1.3147148.
   *   shift 1, raw 0:    2.4747475/0.2499872 × 1.3147148 - 2.345 = 10.6700125 -> 10.67
   *   shift 1, raw -2.5: -0.0252525/0.2499872 × 1.3147148 - 2.345 = -2.4778062 -> -2.48
   * Rounding the means and SDs to 2 decimals first would give 10.59 for raw 0, not 10.67:
   * so this example also proves no intermediate value is rounded.
   */
  it('confirmed rules: negative marks and an exact .xx5, rounded half away from zero only at the end', () => {
    const ex1 = normalise([
      { applicantId: 'a1', shift: 1, quarters: -8 },
      { applicantId: 'a2', shift: 1, quarters: 0 },
      { applicantId: 'a3', shift: 1, quarters: 8 },
      { applicantId: 'b1', shift: 2, quarters: 4 },
      { applicantId: 'b2', shift: 2, quarters: 12 },
    ]);
    expect(Object.fromEntries(ex1.marks.map((m) => [m.applicantId, m.normalisedHundredths]))).toEqual({ a1: -131, a2: 80, a3: 291, b1: -92, b2: 252 });
    // Statistics are kept unrounded.
    expect(ex1.overall.mean).toBe(0.8);
    expect(ex1.overall.sd).toBeCloseTo(Math.sqrt(2.96), 14);
    expect(ex1.shiftStats[0].sd).toBeCloseTo(Math.sqrt(8 / 3), 14);

    const shift1 = [...Array.from({ length: 98 }, (_, i) => ({ applicantId: `s1-${String(i).padStart(3, '0')}`, shift: 1, quarters: -10 })), { applicantId: 's1-zero', shift: 1, quarters: 0 }];
    const ex2 = normalise([...shift1, { applicantId: 's2-only', shift: 2, quarters: 42 }]);
    const mark = (id: string) => ex2.marks.find((m) => m.applicantId === id)!.normalisedHundredths;
    expect(ex2.overall.mean).toBeCloseTo(-2.345, 14);
    expect(mark('s2-only')).toBe(-235); // -2.345 -> -2.35, away from zero
    expect(mark('s1-zero')).toBe(1067); // not 1059, which intermediate rounding would give
    expect(mark('s1-000')).toBe(-248);

    // The mirror image rounds the other way: +2.345 -> +2.35.
    const mirror = normalise([...shift1.map((m) => ({ ...m, quarters: -m.quarters })), { applicantId: 's2-only', shift: 2, quarters: -42 }]);
    expect(mirror.marks.find((m) => m.applicantId === 's2-only')!.normalisedHundredths).toBe(235);
    expect(toHundredthsHalfAwayFromZero(-2.345)).toBe(-235);
    expect(toHundredthsHalfAwayFromZero(2.345)).toBe(235);
    expect(toHundredthsHalfAwayFromZero(-0.005)).toBe(-1);

    // The scenario runner's INDEPENDENT recomputation follows the same rules and agrees exactly.
    for (const ex of [ex1, ex2, mirror]) {
      const again = recomputeNormalisation(ex.marks.map((m) => ({ applicantId: m.applicantId, shift: m.shift, rawQuarters: m.quarters })));
      for (const m of ex.marks) expect(again.get(m.applicantId)).toBe(m.normalisedHundredths);
    }
  });

  it('does not depend on the order of the input', () => {
    const a = normalise(marks);
    const b = normalise([...marks].reverse());
    expect(b).toEqual(a);
  });
});
