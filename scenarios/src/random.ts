/**
 * Seeded randomness. The same seed always produces the same applicants in the
 * same order, so a failing run can be repeated exactly.
 */

/** mulberry32: a tiny, well-known 32-bit PRNG. Good enough for test data. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max]. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }

  /** k distinct items, in random order. */
  sample<T>(items: readonly T[], k: number): T[] {
    const pool = [...items];
    const out: T[] = [];
    for (let i = 0; i < k; i++) out.push(pool.splice(this.int(0, pool.length - 1), 1)[0]);
    return out;
  }

  chance(p: number): boolean {
    return this.next() < p;
  }
}

const FIRST = ['Aarav', 'Ananya', 'Vihaan', 'Diya', 'Arjun', 'Saanvi', 'Kabir', 'Meera', 'Rohan', 'Isha', 'Kiran', 'Lakshmi'];
const LAST = ['Reddy', 'Rao', 'Naidu', 'Sharma', 'Iyer', 'Khan', 'Das', 'Patel', 'Menon', 'Varma', 'Singh', 'Gupta'];
const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);

export interface ApplicantData {
  name: string;
  dateOfBirth: string;
  photoKey: string;
  districtPrefs: string[];
  accessibility: { groundFloor: boolean; scribe: boolean };
  feeWaiver: boolean;
}

/** A plausible, entirely fictional applicant. */
export function makeApplicant(rng: Rng, overrides: Partial<ApplicantData> = {}): ApplicantData {
  const year = rng.int(1985, 2004);
  const month = String(rng.int(1, 12)).padStart(2, '0');
  const day = String(rng.int(1, 28)).padStart(2, '0');
  const groundFloor = rng.chance(0.05);
  return {
    name: `${rng.pick(FIRST)} ${rng.pick(LAST)}`,
    dateOfBirth: `${year}-${month}-${day}`,
    photoKey: `photos/demo-${rng.int(1, 999_999)}.jpg`,
    districtPrefs: rng.sample(DISTRICTS, 3),
    accessibility: { groundFloor, scribe: groundFloor && rng.chance(0.3) },
    feeWaiver: rng.chance(0.2),
    ...overrides,
  };
}
