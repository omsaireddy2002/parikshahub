import { describe, expect, it } from 'vitest';
import { meanAndPopulationSd, normalise, toHundredthsHalfAwayFromZero } from '../src/normalise';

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

  it('does not depend on the order of the input', () => {
    const a = normalise(marks);
    const b = normalise([...marks].reverse());
    expect(b).toEqual(a);
  });
});
