import { Rng } from '@pariksha/shared';

export { Rng };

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
    // One of the 100 placeholder photos the allocation service uploads at start (never a real face).
    photoKey: `generated/placeholder-${String(rng.int(0, 99)).padStart(3, '0')}.png`,
    districtPrefs: rng.sample(DISTRICTS, 3),
    accessibility: { groundFloor, scribe: groundFloor && rng.chance(0.3) },
    feeWaiver: rng.chance(0.2),
    ...overrides,
  };
}
