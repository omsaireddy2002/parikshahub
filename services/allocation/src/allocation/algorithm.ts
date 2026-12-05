import { createHash } from 'node:crypto';

/**
 * Seat allocation: a pure function from a snapshot to placements.
 * No database, no clock, no randomness, so the same snapshot always gives the
 * same result (invariant 3), and it can be tested exhaustively in memory.
 *
 * The rules (decision record DR6 in docs/solution.md):
 *
 *  1. Order. Candidates are placed one at a time in a fixed order:
 *       tier 0  needs a scribe (scribe slot + ground-floor seat: scarcest)
 *       tier 1  needs a ground-floor seat
 *       tier 2  everyone else
 *     then by application time, then by applicant id (final tie-breaker).
 *     Accessibility needs are a hard constraint, so they go before anyone can
 *     take the seats they need.
 *
 *  2. District. Try preference 1, then 2, then 3. If none has a suitable seat,
 *     use the first district in code order (D01, D02, ...) that has one, and
 *     mark the seat "outside preference" so it is visible and explainable.
 *
 *  3. Centre and shift inside a district. The centre/shift with the most free
 *     seats of the kind the candidate needs (ground-floor seats for
 *     accessibility candidates, any seat otherwise), ties by centre id, then
 *     shift. This spreads candidates across centres instead of filling the
 *     first one.
 *
 *  4. Seat number. Seats in a centre/shift are numbered in placement order,
 *     1, 2, 3, ... Seats 1..groundFloorSeats are on the ground floor. Because
 *     every accessibility candidate is placed before anyone else, they always
 *     receive the low (ground-floor) numbers.
 *
 *  5. Failure. If a candidate cannot be placed anywhere (no suitable seat in
 *     any district), the whole run fails with a report. Nobody is ever put on
 *     a seat that does not meet their needs.
 */

export const ALGORITHM_VERSION = 'alloc-v1';

export interface ApplicantInput {
  id: string;
  appliedAt: string; // ISO-8601 UTC, e.g. 2026-10-01T09:30:00.000Z (sorts as text)
  districtPrefs: string[]; // exactly 3, most preferred first
  needsGroundFloor: boolean;
  needsScribe: boolean; // implies a ground-floor seat
}

export interface CentreShiftInput {
  centreId: string;
  districtCode: string;
  shift: number;
  seats: number;
  groundFloorSeats: number;
  scribeSlots: number;
}

export interface Placement {
  applicantId: string;
  centreId: string;
  shift: number;
  seatNumber: number;
  districtCode: string;
  preferenceRank: number | null; // null = outside all preferences
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface Unplaced {
  applicantId: string;
  need: 'SCRIBE' | 'GROUND_FLOOR' | 'NONE';
  reason: string;
}

export interface DistrictFill {
  districtCode: string;
  capacity: number;
  allocated: number;
}

export interface AllocationResult {
  ok: boolean;
  placements: Placement[]; // in placement order
  unplaced: Unplaced[];
  stats: {
    eligible: number;
    allocated: number;
    byPreferenceRank: { first: number; second: number; third: number; outside: number };
    accessibility: number;
    perDistrict: DistrictFill[];
  };
}

/** Plain string comparison. Never localeCompare: its order depends on the machine's locale. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function tier(a: ApplicantInput): number {
  if (a.needsScribe) return 0;
  if (a.needsGroundFloor) return 1;
  return 2;
}

export function placementOrder(a: ApplicantInput, b: ApplicantInput): number {
  return tier(a) - tier(b) || cmp(a.appliedAt, b.appliedAt) || cmp(a.id, b.id);
}

interface SlotState {
  cs: CentreShiftInput;
  used: number; // seats given out so far = last seat number
  scribesUsed: number;
}

export function allocate(applicantsIn: readonly ApplicantInput[], centreShiftsIn: readonly CentreShiftInput[]): AllocationResult {
  // Copy and sort both inputs: the result must not depend on the order the
  // database happened to return rows in.
  const applicants = [...applicantsIn].sort(placementOrder);
  const centreShifts = [...centreShiftsIn].sort((x, y) => cmp(x.centreId, y.centreId) || x.shift - y.shift);

  // District -> its centre/shifts, already in (centreId, shift) order.
  // The Map is only ever read by key, never iterated, so its order is irrelevant.
  const byDistrict = new Map<string, SlotState[]>();
  for (const cs of centreShifts) {
    const list = byDistrict.get(cs.districtCode) ?? [];
    list.push({ cs, used: 0, scribesUsed: 0 });
    byDistrict.set(cs.districtCode, list);
  }
  const districtOrder = [...new Set(centreShifts.map((c) => c.districtCode))].sort(cmp);

  let accessibilityPhaseOver = false;

  /** The best centre/shift in one district for this candidate, or null. */
  function bestSlot(district: string, a: ApplicantInput): SlotState | null {
    const needsGf = a.needsGroundFloor || a.needsScribe;
    let best: SlotState | null = null;
    let bestFree = 0;
    for (const slot of byDistrict.get(district) ?? []) {
      if (slot.used >= slot.cs.seats) continue;
      if (needsGf && slot.used >= slot.cs.groundFloorSeats) continue; // next seat number would not be ground floor
      if (a.needsScribe && slot.scribesUsed >= slot.cs.scribeSlots) continue;
      const free = needsGf ? slot.cs.groundFloorSeats - slot.used : slot.cs.seats - slot.used;
      // Strictly greater: on a tie the earlier slot (lower centre id, then shift) wins.
      if (free > bestFree) {
        best = slot;
        bestFree = free;
      }
    }
    return best;
  }

  const placements: Placement[] = [];
  const unplaced: Unplaced[] = [];
  const byRank = { first: 0, second: 0, third: 0, outside: 0 };

  for (const a of applicants) {
    const needsGf = a.needsGroundFloor || a.needsScribe;
    // Safety net for rule 4: ground-floor numbering is only valid while no
    // non-accessibility candidate has been placed yet.
    if (needsGf && accessibilityPhaseOver) throw new Error('bug: accessibility candidate after the accessibility phase');
    if (!needsGf) accessibilityPhaseOver = true;

    let slot: SlotState | null = null;
    let rank: number | null = null;
    for (let i = 0; i < a.districtPrefs.length && !slot; i++) {
      slot = bestSlot(a.districtPrefs[i], a);
      if (slot) rank = i + 1;
    }
    for (let i = 0; i < districtOrder.length && !slot; i++) {
      slot = bestSlot(districtOrder[i], a); // rank stays null: outside preference
    }

    if (!slot) {
      const need = a.needsScribe ? 'SCRIBE' : a.needsGroundFloor ? 'GROUND_FLOOR' : 'NONE';
      const reason =
        need === 'SCRIBE' ? 'no ground-floor seat with a free scribe slot in any district'
        : need === 'GROUND_FLOOR' ? 'no free ground-floor seat in any district'
        : 'no free seat in any district';
      unplaced.push({ applicantId: a.id, need, reason });
      continue;
    }

    slot.used += 1;
    if (a.needsScribe) slot.scribesUsed += 1;
    placements.push({
      applicantId: a.id,
      centreId: slot.cs.centreId,
      shift: slot.cs.shift,
      seatNumber: slot.used,
      districtCode: slot.cs.districtCode,
      preferenceRank: rank,
      needsGroundFloor: needsGf,
      needsScribe: a.needsScribe,
    });
    if (rank === 1) byRank.first++;
    else if (rank === 2) byRank.second++;
    else if (rank === 3) byRank.third++;
    else byRank.outside++;
  }

  const perDistrict = districtOrder.map((d) => {
    const slots = byDistrict.get(d)!;
    return {
      districtCode: d,
      capacity: slots.reduce((n, s) => n + s.cs.seats, 0),
      allocated: slots.reduce((n, s) => n + s.used, 0),
    };
  });

  return {
    ok: unplaced.length === 0,
    placements,
    unplaced,
    stats: {
      eligible: applicants.length,
      allocated: placements.length,
      byPreferenceRank: byRank,
      accessibility: placements.filter((p) => p.needsGroundFloor).length,
      perDistrict,
    },
  };
}

/** sha256 over the canonical snapshot (sorted), plus the algorithm version. */
export function inputHash(applicants: readonly ApplicantInput[], centreShifts: readonly CentreShiftInput[]): string {
  const h = createHash('sha256');
  h.update(`${ALGORITHM_VERSION}\n`);
  for (const a of [...applicants].sort((x, y) => cmp(x.id, y.id))) {
    h.update(`A|${a.id}|${a.appliedAt}|${a.districtPrefs.join(',')}|${a.needsGroundFloor ? 1 : 0}|${a.needsScribe ? 1 : 0}\n`);
  }
  for (const c of [...centreShifts].sort((x, y) => cmp(x.centreId, y.centreId) || x.shift - y.shift)) {
    h.update(`C|${c.centreId}|${c.districtCode}|${c.shift}|${c.seats}|${c.groundFloorSeats}|${c.scribeSlots}\n`);
  }
  return h.digest('hex');
}

/** sha256 over the sorted (applicantId, centreId, shift, seatNumber) list. */
export function resultHash(placements: readonly Pick<Placement, 'applicantId' | 'centreId' | 'shift' | 'seatNumber'>[]): string {
  const h = createHash('sha256');
  for (const p of [...placements].sort((x, y) => cmp(x.applicantId, y.applicantId))) {
    h.update(`${p.applicantId},${p.centreId},${p.shift},${p.seatNumber}\n`);
  }
  return h.digest('hex');
}
