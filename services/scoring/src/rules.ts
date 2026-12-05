/**
 * Scoring rules (the brief's "Paper" facts), as a pure function.
 *
 * Marks are kept in integer QUARTER-units so no floating point is ever
 * involved: correct +4 (= +1), wrong -1 (= -0.25), blank 0. A dropped question
 * gives everyone +4, whatever they marked (or if they left it blank). A
 * question with several correct answers accepts any of them.
 */

export const QUESTIONS = 150;
export const BLANK = '-';
export const OPTIONS = ['A', 'B', 'C', 'D'] as const;

export type KeyEntry = { q: number; accepted: string[] } | { q: number; dropped: true };

export const QUARTERS = { correct: 4, wrong: -1, blank: 0, dropped: 4 } as const;

export interface SheetScore {
  quarters: number;
  correct: number; // includes dropped questions (everyone gets the mark)
  wrong: number;
  blank: number;
}

export function isDropped(entry: KeyEntry): entry is { q: number; dropped: true } {
  return (entry as { dropped?: boolean }).dropped === true;
}

/** Marks for one question, in quarters. */
export function questionQuarters(entry: KeyEntry, marked: string): number {
  if (isDropped(entry)) return QUARTERS.dropped;
  if (marked === BLANK) return QUARTERS.blank;
  return entry.accepted.includes(marked) ? QUARTERS.correct : QUARTERS.wrong;
}

export function scoreSheet(responses: string, key: KeyEntry[]): SheetScore {
  if (responses.length !== QUESTIONS || key.length !== QUESTIONS) {
    throw new Error(`expected ${QUESTIONS} responses and key entries, got ${responses.length} and ${key.length}`);
  }
  const s: SheetScore = { quarters: 0, correct: 0, wrong: 0, blank: 0 };
  for (let i = 0; i < QUESTIONS; i++) {
    const entry = key[i];
    const marked = responses[i];
    const q = questionQuarters(entry, marked);
    s.quarters += q;
    if (isDropped(entry) || q === QUARTERS.correct) s.correct++;
    else if (marked === BLANK) s.blank++;
    else s.wrong++;
  }
  return s;
}

/** Quarters to the displayed mark: 573 -> "143.25". Exact (quarters are multiples of 0.25). */
export function quartersToMarks(quarters: number): number {
  return quarters / 4;
}

/** Validate a key before it is published: 150 entries, q = 1..150 in order, answers from A-D. */
export function validateKey(answers: unknown): { ok: true; key: KeyEntry[] } | { ok: false; error: string } {
  if (!Array.isArray(answers) || answers.length !== QUESTIONS) return { ok: false, error: `answers must be an array of ${QUESTIONS} entries` };
  const key: KeyEntry[] = [];
  for (let i = 0; i < QUESTIONS; i++) {
    const a = answers[i] as { q?: unknown; accepted?: unknown; dropped?: unknown };
    if (a?.q !== i + 1) return { ok: false, error: `entry ${i} must have q = ${i + 1}` };
    if (a.dropped === true) {
      key.push({ q: i + 1, dropped: true });
      continue;
    }
    const acc = a.accepted;
    if (!Array.isArray(acc) || acc.length === 0 || !acc.every((x) => (OPTIONS as readonly string[]).includes(x as string)) || new Set(acc).size !== acc.length) {
      return { ok: false, error: `question ${i + 1}: accepted must be a non-empty list of distinct options A-D, or dropped: true` };
    }
    key.push({ q: i + 1, accepted: [...(acc as string[])].sort() });
  }
  return { ok: true, key };
}

/** Questions whose treatment differs between two keys (changed answers or dropped). */
export function changedQuestions(oldKey: KeyEntry[], newKey: KeyEntry[]): number[] {
  const describe = (e: KeyEntry) => (isDropped(e) ? 'DROPPED' : e.accepted.join(','));
  const out: number[] = [];
  for (let i = 0; i < QUESTIONS; i++) if (describe(oldKey[i]) !== describe(newKey[i])) out.push(i + 1);
  return out;
}
