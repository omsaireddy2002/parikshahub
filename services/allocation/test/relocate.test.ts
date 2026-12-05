import { describe, expect, it } from 'vitest';
import { allocate, resultHash, type ApplicantInput, type CentreShiftInput } from '../src/allocation/algorithm';
import { relocate, slotKey, type PreviousSeat } from '../src/allocation/relocate';

/** Centre cancellation as a pure function (Scenario 3, DR31). */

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
const seatsOf = (applicants: ApplicantInput[], centres: CentreShiftInput[]): PreviousSeat[] => {
  const r = allocate(applicants, centres);
  expect(r.ok).toBe(true);
  return r.placements;
};

describe('relocate (centre cancellation)', () => {
  it('moves only the cancelled centre\'s candidates; everyone else keeps their exact seat', () => {
    const centres = [cs('C1', 'D01', 1, 10, 2, 1), cs('C2', 'D01', 1, 10, 2, 1), cs('C3', 'D02', 1, 10, 2, 1)];
    const applicants = Array.from({ length: 18 }, (_, i) => app([i % 2 ? 'D01' : 'D02', 'D02', 'D03']));
    const previous = seatsOf(applicants, centres);
    const cancelled = new Set([slotKey('C1', 1)]);
    const r = relocate(previous, centres, cancelled, applicants);
    expect(r.ok).toBe(true);
    const movers = new Set(previous.filter((p) => p.centreId === 'C1').map((p) => p.applicantId));
    expect(new Set(r.moves.map((m) => m.applicantId))).toEqual(movers);
    const after = new Map(r.placements.map((p) => [p.applicantId, p]));
    for (const p of previous) {
      if (movers.has(p.applicantId)) expect(after.get(p.applicantId)!.centreId).not.toBe('C1');
      else expect(after.get(p.applicantId)).toEqual(p);
    }
    expect(r.placements).toHaveLength(previous.length);
  });

  it('never overfills, keeps seats unique, and prefers the candidate\'s own districts then the fixed fallback', () => {
    const centres = [cs('C1', 'D01', 1, 4), cs('C2', 'D02', 1, 3), cs('C3', 'D03', 1, 5)];
    const a = [app(['D01', 'D02', 'D03']), app(['D01', 'D02', 'D03']), app(['D01', 'D03', 'D02']), app(['D01', 'D02', 'D03']), app(['D02', 'D01', 'D03'])];
    const previous = seatsOf(a, centres);
    const r = relocate(previous, centres, new Set([slotKey('C1', 1)]), a);
    expect(r.ok).toBe(true);
    const per = new Map<string, number>();
    const seats = new Set<string>();
    for (const p of r.placements) {
      per.set(p.centreId, (per.get(p.centreId) ?? 0) + 1);
      expect(seats.has(`${p.centreId}/${p.seatNumber}`)).toBe(false);
      seats.add(`${p.centreId}/${p.seatNumber}`);
    }
    expect(per.get('C2')!).toBeLessThanOrEqual(3);
    expect(per.get('C3')!).toBeLessThanOrEqual(5);
    // Earlier applicants go to their 2nd preference first; when D02 is full, the next goes on.
    const third = r.moves.find((m) => m.applicantId === a[2].id)!;
    expect(third.to.districtCode).toBe('D03');
    expect(third.to.preferenceRank).toBe(2);
  });

  it('keeps the candidate\'s own shift when that shift has room in the district', () => {
    const centres = [cs('C1', 'D01', 2, 5), cs('C2', 'D01', 1, 50), cs('C2', 'D01', 2, 5)];
    const a = [app(['D01', 'D02', 'D03'])];
    const previous: PreviousSeat[] = [{ applicantId: a[0].id, centreId: 'C1', shift: 2, seatNumber: 1, districtCode: 'D01', preferenceRank: 1, needsGroundFloor: false, needsScribe: false }];
    const r = relocate(previous, centres, new Set([slotKey('C1', 2)]), a);
    expect(r.moves[0].to).toMatchObject({ centreId: 'C2', shift: 2 }); // not shift 1, although it has more free seats
  });

  it('an accessibility candidate gets a ground-floor seat; if none is free, one holder is renumbered in the same centre/shift', () => {
    // C2: 5 seats, 2 on the ground floor, both held by candidates who do not need them.
    const centres = [cs('C1', 'D01', 1, 5, 2, 1), cs('C2', 'D01', 1, 5, 2, 1)];
    const scribe = app(['D01', 'D02', 'D03'], { needsScribe: true });
    const others = [app(['D01', 'D02', 'D03']), app(['D01', 'D02', 'D03'])];
    const previous: PreviousSeat[] = [
      { applicantId: scribe.id, centreId: 'C1', shift: 1, seatNumber: 1, districtCode: 'D01', preferenceRank: 1, needsGroundFloor: true, needsScribe: true },
      { applicantId: others[0].id, centreId: 'C2', shift: 1, seatNumber: 1, districtCode: 'D01', preferenceRank: 1, needsGroundFloor: false, needsScribe: false },
      { applicantId: others[1].id, centreId: 'C2', shift: 1, seatNumber: 2, districtCode: 'D01', preferenceRank: 1, needsGroundFloor: false, needsScribe: false },
    ];
    const r = relocate(previous, centres, new Set([slotKey('C1', 1)]), [scribe, ...others]);
    expect(r.ok).toBe(true);
    const moved = r.moves.find((m) => m.applicantId === scribe.id)!;
    expect(moved.to).toMatchObject({ centreId: 'C2', shift: 1, seatNumber: 2, needsScribe: true });
    const renumbered = r.moves.find((m) => m.kind === 'SEAT_RENUMBERED')!;
    expect(renumbered).toMatchObject({ applicantId: others[1].id, from: { centreId: 'C2', shift: 1, seatNumber: 2 } });
    expect(renumbered.to).toMatchObject({ centreId: 'C2', shift: 1, seatNumber: 3 }); // same centre and shift
    expect(r.moves).toHaveLength(2); // nobody else touched
  });

  it('refuses (moves nobody) when someone cannot be placed', () => {
    const centres = [cs('C1', 'D01', 1, 3), cs('C2', 'D01', 1, 1)];
    const a = [app(['D01', 'D02', 'D03']), app(['D01', 'D02', 'D03'])];
    const previous: PreviousSeat[] = a.map((x, i) => ({ applicantId: x.id, centreId: 'C1', shift: 1, seatNumber: i + 1, districtCode: 'D01', preferenceRank: 1, needsGroundFloor: false, needsScribe: false }));
    const r = relocate(previous, centres, new Set([slotKey('C1', 1)]), a);
    expect(r.ok).toBe(false);
    expect(r.unplaced).toHaveLength(1);
  });

  it('is deterministic: the same previous seats and cancellation give the identical result, whatever the input order', () => {
    const centres = Array.from({ length: 12 }, (_, i) => cs(`C${i}`, `D0${(i % 4) + 1}`, (i % 3) + 1, 30, 6, 2));
    const applicants = Array.from({ length: 200 }, (_, i) =>
      app([`D0${(i % 4) + 1}`, `D0${((i + 1) % 4) + 1}`, `D0${((i + 2) % 4) + 1}`], { needsGroundFloor: i % 17 === 0, needsScribe: i % 41 === 0 }),
    );
    const previous = seatsOf(applicants, centres);
    const cancelled = new Set([slotKey('C0', 1), slotKey('C5', 3)]);
    const a = relocate(previous, centres, cancelled, applicants);
    const b = relocate([...previous].reverse(), [...centres].reverse(), cancelled, [...applicants].reverse());
    expect(a.ok).toBe(true);
    expect(resultHash(b.placements)).toBe(resultHash(a.placements));
    expect(b.moves.map((m) => m.applicantId)).toEqual(a.moves.map((m) => m.applicantId));
  });
});
