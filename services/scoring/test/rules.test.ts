import { describe, expect, it } from 'vitest';
import { changedQuestions, questionQuarters, quartersToMarks, scoreSheet, validateKey, type KeyEntry } from '../src/rules';

/** The paper's scoring rules, in integer quarter-units. */

const key = (overrides: Record<number, KeyEntry> = {}): KeyEntry[] =>
  Array.from({ length: 150 }, (_, i) => overrides[i + 1] ?? { q: i + 1, accepted: ['A'] });

describe('scoring rules', () => {
  it('correct +1, wrong -0.25, blank 0 (as +4, -1, 0 quarters)', () => {
    expect(questionQuarters({ q: 1, accepted: ['B'] }, 'B')).toBe(4);
    expect(questionQuarters({ q: 1, accepted: ['B'] }, 'C')).toBe(-1);
    expect(questionQuarters({ q: 1, accepted: ['B'] }, '-')).toBe(0);
  });

  it('a question with two correct answers accepts either, and only those', () => {
    const q = { q: 1, accepted: ['B', 'D'] };
    expect(questionQuarters(q, 'B')).toBe(4);
    expect(questionQuarters(q, 'D')).toBe(4);
    expect(questionQuarters(q, 'A')).toBe(-1);
  });

  it('a dropped question gives everyone +1, including those who left it blank or marked anything', () => {
    const q = { q: 1, dropped: true as const };
    for (const marked of ['A', 'B', 'C', 'D', '-']) expect(questionQuarters(q, marked)).toBe(4);
  });

  it('scores a whole sheet: 100 right, 30 wrong, 20 blank = 92.5 marks', () => {
    const responses = 'A'.repeat(100) + 'B'.repeat(30) + '-'.repeat(20);
    const s = scoreSheet(responses, key());
    expect(s).toEqual({ quarters: 100 * 4 - 30, correct: 100, wrong: 30, blank: 20 });
    expect(quartersToMarks(s.quarters)).toBe(92.5);
  });

  it('dropping a question the candidate got wrong adds exactly 1.25', () => {
    const responses = 'B' + 'A'.repeat(149);
    const before = scoreSheet(responses, key());
    const after = scoreSheet(responses, key({ 1: { q: 1, dropped: true } }));
    expect(quartersToMarks(after.quarters - before.quarters)).toBe(1.25);
  });

  it('marks stay exact in quarters (no floating point drift over 150 questions)', () => {
    const responses = 'B'.repeat(150); // all wrong
    expect(scoreSheet(responses, key()).quarters).toBe(-150);
    expect(quartersToMarks(-150)).toBe(-37.5);
  });

  it('validates keys: 150 entries, in order, options A-D, or dropped', () => {
    expect(validateKey(key()).ok).toBe(true);
    expect(validateKey(key().slice(0, 149)).ok).toBe(false);
    expect(validateKey(key({ 5: { q: 5, accepted: ['E'] } })).ok).toBe(false);
    expect(validateKey(key({ 5: { q: 6, accepted: ['A'] } })).ok).toBe(false);
    expect(validateKey(key({ 5: { q: 5, accepted: [] } })).ok).toBe(false);
  });

  it('lists exactly the questions whose treatment changed', () => {
    const revised = key({ 10: { q: 10, accepted: ['A', 'C'] }, 20: { q: 20, accepted: ['B'] }, 40: { q: 40, dropped: true } });
    expect(changedQuestions(key(), revised)).toEqual([10, 20, 40]);
  });
});
