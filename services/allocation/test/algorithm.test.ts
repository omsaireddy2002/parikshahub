import { describe, expect, it } from 'vitest';
import { Rng } from '@pariksha/shared';
import { allocate, inputHash, resultHash, type ApplicantInput, type CentreShiftInput } from '../src/allocation/algorithm';

/** The pure algorithm, in memory: invariants 2 and 3 on hand-made and random inputs. */

const cs = (centreId: string, districtCode: string, shift: number, seats: number, gf = 0, scribe = 0): CentreShiftInput => ({
  centreId,
  districtCode,
  shift,
  seats,
  groundFloorSeats: gf,
  scribeSlots: scribe,
});
let n = 0;
const app = (prefs: string[], extra: Partial<ApplicantInput> = {}): ApplicantInput => {
  n++;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    appliedAt: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString(),
    districtPrefs: prefs,
    needsGroundFloor: false,
    needsScribe: false,
    ...extra,
  };
};

/** Every property invariants 2 and 3 demand of a result. Returns a list of problems. */
function violations(applicants: ApplicantInput[], centres: CentreShiftInput[], r: ReturnType<typeof allocate>): string[] {
  const problems: string[] = [];
  const cap = new Map(centres.map((c) => [`${c.centreId}/${c.shift}`, c]));
  const perSlot = new Map<string, number>();
  const scribes = new Map<string, number>();
  const seen = new Set<string>();
  const seats = new Set<string>();
  for (const p of r.placements) {
    const key = `${p.centreId}/${p.shift}`;
    const c = cap.get(key)!;
    if (seen.has(p.applicantId)) problems.push(`two seats for ${p.applicantId}`);
    seen.add(p.applicantId);
    if (seats.has(`${key}/${p.seatNumber}`)) problems.push(`seat shared ${key}/${p.seatNumber}`);
    seats.add(`${key}/${p.seatNumber}`);
    if (p.seatNumber < 1 || p.seatNumber > c.seats) problems.push(`seat number out of range at ${key}`);
    perSlot.set(key, (perSlot.get(key) ?? 0) + 1);
    if (p.needsGroundFloor && p.seatNumber > c.groundFloorSeats) problems.push(`not ground floor: ${p.applicantId}`);
    if (p.needsScribe) scribes.set(key, (scribes.get(key) ?? 0) + 1);
    if (p.districtCode !== c.districtCode) problems.push('district mismatch');
    const a = applicants.find((x) => x.id === p.applicantId)!;
    if (p.preferenceRank !== null && a.districtPrefs[p.preferenceRank - 1] !== p.districtCode) problems.push('wrong preference rank');
  }
  for (const [key, used] of perSlot) if (used > cap.get(key)!.seats) problems.push(`over capacity ${key}`);
  for (const [key, used] of scribes) if (used > cap.get(key)!.scribeSlots) problems.push(`scribes over ${key}`);
  if (r.ok && seen.size !== applicants.length) problems.push('ok but not everyone placed');
  if (seen.size + r.unplaced.length !== applicants.length) problems.push('placed + unplaced != applicants');
  return problems;
}

describe('allocation algorithm', () => {
  it('gives the identical result whatever order the input arrives in', () => {
    const centres = [cs('C1', 'D01', 1, 3, 1, 1), cs('C1', 'D01', 2, 3, 1, 0), cs('C2', 'D02', 1, 4, 2, 1)];
    const applicants = [
      app(['D01', 'D02', 'D03']),
      app(['D01', 'D02', 'D03'], { needsGroundFloor: true }),
      app(['D02', 'D01', 'D03'], { needsScribe: true }),
      app(['D01', 'D03', 'D02']),
      app(['D02', 'D01', 'D03']),
    ];
    const a = allocate(applicants, centres);
    const b = allocate([...applicants].reverse(), [...centres].reverse());
    expect(b.placements).toEqual(a.placements);
    expect(resultHash(b.placements)).toBe(resultHash(a.placements));
    expect(inputHash([...applicants].reverse(), [...centres].reverse())).toBe(inputHash(applicants, centres));
  });

  it('follows preference 1, then 2, then 3, earlier applicants first', () => {
    const centres = [cs('C1', 'D01', 1, 1), cs('C2', 'D02', 1, 1), cs('C3', 'D03', 1, 1)];
    const early = app(['D01', 'D02', 'D03']);
    const late = app(['D01', 'D02', 'D03']);
    const later = app(['D01', 'D02', 'D03']);
    const r = allocate([later, late, early], centres);
    const byId = new Map(r.placements.map((p) => [p.applicantId, p]));
    expect(byId.get(early.id)!.preferenceRank).toBe(1);
    expect(byId.get(late.id)!.preferenceRank).toBe(2);
    expect(byId.get(later.id)!.preferenceRank).toBe(3);
  });

  it('breaks an application-time tie by applicant id', () => {
    const centres = [cs('C1', 'D01', 1, 1), cs('C2', 'D02', 1, 1)];
    const a = { ...app(['D01', 'D02', 'D03']), id: '00000000-0000-4000-8000-00000000000b' };
    const b = { ...app(['D01', 'D02', 'D03']), id: '00000000-0000-4000-8000-00000000000a', appliedAt: a.appliedAt };
    const r = allocate([a, b], centres);
    expect(r.placements[0].applicantId).toBe(b.id); // smaller id first
    expect(r.placements[0].districtCode).toBe('D01');
  });

  it('places accessibility candidates first, on ground-floor seats, even if they applied last', () => {
    const centres = [cs('C1', 'D01', 1, 2, 1, 0)];
    const first = app(['D01', 'D02', 'D03']);
    const needsGf = app(['D01', 'D02', 'D03'], { needsGroundFloor: true });
    const r = allocate([first, needsGf], centres);
    const gf = r.placements.find((p) => p.applicantId === needsGf.id)!;
    expect(gf.seatNumber).toBe(1);
    expect(r.ok).toBe(true);
  });

  it('balances load: picks the centre/shift with the most free seats, ties by centre id then shift', () => {
    const centres = [cs('C2', 'D01', 1, 10), cs('C1', 'D01', 2, 10), cs('C1', 'D01', 1, 10)];
    const r = allocate([app(['D01', 'D02', 'D03']), app(['D01', 'D02', 'D03']), app(['D01', 'D02', 'D03'])], centres);
    expect(r.placements.map((p) => `${p.centreId}/${p.shift}`)).toEqual(['C1/1', 'C1/2', 'C2/1']);
  });

  it('marks a seat outside preference when all three preferred districts are full', () => {
    const centres = [cs('C1', 'D01', 1, 1), cs('C9', 'D09', 1, 5)];
    const a = app(['D01', 'D02', 'D03']);
    const b = app(['D01', 'D02', 'D03']);
    const r = allocate([a, b], centres);
    const pb = r.placements.find((p) => p.applicantId === b.id)!;
    expect(pb.preferenceRank).toBeNull();
    expect(pb.districtCode).toBe('D09');
    expect(r.stats.byPreferenceRank.outside).toBe(1);
  });

  it('fails loudly instead of putting an accessibility candidate on an unsuitable seat', () => {
    const centres = [cs('C1', 'D01', 1, 100, 1, 0)]; // one ground-floor seat, no scribe slot
    const scribe = app(['D01', 'D02', 'D03'], { needsScribe: true });
    const gf1 = app(['D01', 'D02', 'D03'], { needsGroundFloor: true });
    const gf2 = app(['D01', 'D02', 'D03'], { needsGroundFloor: true });
    const everyone = [scribe, gf1, gf2, app(['D01', 'D02', 'D03'])];
    const r = allocate(everyone, centres);
    expect(r.ok).toBe(false);
    expect(r.unplaced.map((u) => [u.applicantId, u.need])).toEqual([
      [scribe.id, 'SCRIBE'],
      [gf2.id, 'GROUND_FLOOR'],
    ]);
    // Nobody who WAS placed is on an unsuitable seat.
    expect(violations(everyone, centres, r)).toEqual([]);
  });

  it('fails when there are simply more candidates than seats', () => {
    const r = allocate([app(['D01', 'D02', 'D03']), app(['D01', 'D02', 'D03'])], [cs('C1', 'D01', 1, 1)]);
    expect(r.ok).toBe(false);
    expect(r.unplaced).toHaveLength(1);
  });

  it('holds invariants 2 and 3 on 300 random inputs, and is deterministic on each', () => {
    const rng = new Rng(20261205);
    for (let iteration = 0; iteration < 300; iteration++) {
      const districts = Array.from({ length: rng.int(3, 6) }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
      const centres: CentreShiftInput[] = [];
      for (let c = 1; c <= rng.int(1, 8); c++) {
        const district = rng.pick(districts);
        for (let shift = 1; shift <= 3; shift++) {
          const seats = rng.int(1, 12);
          const gf = rng.int(0, seats);
          centres.push(cs(`C${c}`, district, shift, seats, gf, rng.int(0, gf)));
        }
      }
      const total = centres.reduce((s, c) => s + c.seats, 0);
      const applicants = Array.from({ length: rng.int(0, total + 3) }, () => {
        const gf = rng.chance(0.15);
        return app(rng.sample(districts, 3), {
          needsGroundFloor: gf,
          needsScribe: gf && rng.chance(0.3),
          // Frequent identical times, so the id tie-breaker is exercised.
          appliedAt: new Date(Date.UTC(2026, 9, 1, 0, 0, rng.int(0, 5))).toISOString(),
        });
      });

      const r = allocate(applicants, centres);
      expect(violations(applicants, centres, r), `iteration ${iteration}`).toEqual([]);

      const shuffled = allocate(rng.sample(applicants, applicants.length), rng.sample(centres, centres.length));
      expect(resultHash(shuffled.placements), `iteration ${iteration}`).toBe(resultHash(r.placements));
      expect(shuffled.unplaced, `iteration ${iteration}`).toEqual(r.unplaced);
    }
  });
});
