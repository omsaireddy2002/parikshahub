import { describe, expect, it } from 'vitest';
import { rankCandidates, rowsSha256, type MeritInput } from '../src/merit';

/** Merit order: marks desc, fewer wrong, earlier DOB, roll number. */
const c = (roll: string, h: number, wrong: number, dob: string): MeritInput => ({
  applicantId: `00000000-0000-4000-8000-${roll.slice(1).padStart(12, '0')}`,
  rollNumber: roll,
  name: roll,
  dateOfBirth: dob,
  shift: 1,
  rawQuarters: 0,
  normalisedHundredths: h,
  wrong,
});

describe('merit ranking', () => {
  it('ranks by normalised marks, then fewer wrong answers, then earlier DOB, then roll number', () => {
    const ranked = rankCandidates([
      c('R000000005', 9000, 3, '2000-01-01'), // same marks and wrong as 6, younger
      c('R000000006', 9000, 3, '1999-01-01'), // older: ahead of 5
      c('R000000001', 9500, 9, '2001-01-01'), // highest marks wins despite more wrong answers
      c('R000000004', 9000, 2, '2003-01-01'), // fewer wrong: ahead of 5 and 6
      c('R000000008', 9000, 3, '1999-01-01'), // same as 6 in everything but roll number
      c('R000000007', 8000, 0, '1980-01-01'),
    ]);
    expect(ranked.map((r) => r.rollNumber)).toEqual(['R000000001', 'R000000004', 'R000000006', 'R000000008', 'R000000005', 'R000000007']);
    expect(ranked.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('gives every candidate a unique rank and does not depend on input order', () => {
    const input = Array.from({ length: 200 }, (_, i) => c(`R${String(i + 1).padStart(9, '0')}`, 9000 + (i % 7) * 10, i % 3, `199${i % 5}-01-0${(i % 9) + 1}`));
    const a = rankCandidates(input);
    const b = rankCandidates([...input].reverse());
    expect(b).toEqual(a);
    expect(new Set(a.map((r) => r.rank)).size).toBe(200);
  });

  it('the checksum changes if any published value changes', () => {
    const rows = rankCandidates([c('R000000001', 9000, 1, '2000-01-01'), c('R000000002', 8000, 1, '2000-01-01')]);
    const before = rowsSha256(rows);
    expect(rowsSha256([...rows].reverse())).toBe(before); // order of the array does not matter
    expect(rowsSha256([{ ...rows[0], normalisedHundredths: 9001 }, rows[1]])).not.toBe(before);
  });
});
