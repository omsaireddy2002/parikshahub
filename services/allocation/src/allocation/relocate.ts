import { placementOrder, type ApplicantInput, type CentreShiftInput, type Placement } from './algorithm';

/**
 * Centre cancellation (Scenario 3), as a pure function: previous seats +
 * which centre/shifts are cancelled -> who moves where. No database, no clock,
 * no randomness, so deriving again from the same previous run and the same
 * cancellation gives the identical result.
 *
 * Why not simply re-run the allocation without the centre? A full re-run
 * re-orders everyone, so thousands of candidates far from the cancelled centre
 * would get new seats and new admit cards three days before the exam. The
 * brief says the moved candidates must move "without disturbing anyone else".
 * So everyone else keeps their exact seat, and only these candidates are placed,
 * into seats that are still free.
 *
 * Rules (decision record DR31):
 *  1. Order: the allocation's own order (scribe, ground floor, others; then
 *     application time; then applicant id).
 *  2. District: preference 1, 2, 3, then the fixed fallback order D01, D02, ...
 *     Inside a district, a centre/shift in the candidate's OWN shift first (the
 *     exam date and time do not change); only if none fits, another shift.
 *  3. Centre/shift: the one with the most free seats of the kind needed, ties by
 *     centre id then shift (as in the allocation).
 *  4. Seat: the next free number (seats are numbered contiguously from 1).
 *  5. Ground floor: seats 1..groundFloorSeats are on the ground floor. The full
 *     allocation hands them out in order, so in a busy centre they are all taken,
 *     mostly by candidates who do not need them. If a moved candidate needs a
 *     ground-floor seat and none is free, the non-accessibility holder of the
 *     highest-numbered ground-floor seat in the chosen centre/shift moves to the
 *     next free seat in the SAME centre and shift (only their seat number
 *     changes), and the moved candidate takes that ground-floor seat. This is the
 *     smallest disturbance that still meets a hard constraint; those candidates
 *     are reported as SEAT_RENUMBERED and get a new card too.
 *  6. Nobody is put on a seat that does not meet their needs, and no centre/shift
 *     goes over capacity. If someone cannot be placed, nothing is applied.
 */

export interface PreviousSeat {
  applicantId: string;
  centreId: string;
  shift: number;
  seatNumber: number;
  districtCode: string;
  preferenceRank: number | null;
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface Move {
  applicantId: string;
  kind: 'CENTRE_CANCELLED' | 'SEAT_RENUMBERED';
  from: { centreId: string; shift: number; seatNumber: number };
  to: Placement;
}

export interface RelocationResult {
  ok: boolean;
  moves: Move[]; // in the order they were made
  unplaced: { applicantId: string; reason: string }[];
  /** Every seat of the derived run: previous seats with the moves applied. */
  placements: Placement[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const slotKey = (centreId: string, shift: number) => `${centreId}|${shift}`;

interface Slot {
  cs: CentreShiftInput;
  used: number; // highest seat number given out (seats are contiguous from 1)
  scribesUsed: number;
  /** Seat number -> holder, for ground-floor seats only (to find who can make room). */
  groundFloor: Map<number, { applicantId: string; accessible: boolean }>;
}

export function relocate(
  previous: readonly PreviousSeat[],
  centreShiftsIn: readonly CentreShiftInput[],
  cancelled: ReadonlySet<string>, // slotKey(centreId, shift)
  applicantsIn: readonly ApplicantInput[], // inputs of (at least) every candidate in a cancelled slot
): RelocationResult {
  const centreShifts = [...centreShiftsIn].sort((x, y) => cmp(x.centreId, y.centreId) || x.shift - y.shift);
  const slots = new Map<string, Slot>();
  const byDistrict = new Map<string, Slot[]>();
  for (const cs of centreShifts) {
    if (cancelled.has(slotKey(cs.centreId, cs.shift))) continue;
    const slot: Slot = { cs, used: 0, scribesUsed: 0, groundFloor: new Map() };
    slots.set(slotKey(cs.centreId, cs.shift), slot);
    const list = byDistrict.get(cs.districtCode) ?? [];
    list.push(slot);
    byDistrict.set(cs.districtCode, list);
  }
  const districtOrder = [...new Set(centreShifts.map((c) => c.districtCode))].sort(cmp);

  // Current state of every remaining slot, from the previous seats.
  const seatOf = new Map<string, Placement>();
  const movers: PreviousSeat[] = [];
  for (const p of previous) {
    if (cancelled.has(slotKey(p.centreId, p.shift))) {
      movers.push(p);
      continue;
    }
    seatOf.set(p.applicantId, { ...p });
    const slot = slots.get(slotKey(p.centreId, p.shift));
    if (!slot) throw new Error(`seat at unknown centre/shift ${p.centreId}/${p.shift}`);
    slot.used = Math.max(slot.used, p.seatNumber);
    if (p.needsScribe) slot.scribesUsed++;
    if (p.seatNumber <= slot.cs.groundFloorSeats) slot.groundFloor.set(p.seatNumber, { applicantId: p.applicantId, accessible: p.needsGroundFloor || p.needsScribe });
  }

  const inputs = new Map(applicantsIn.map((a) => [a.id, a]));
  const ordered = movers
    .map((m) => {
      const a = inputs.get(m.applicantId);
      if (!a) throw new Error(`no application data for moving candidate ${m.applicantId}`);
      return { a, from: m };
    })
    .sort((x, y) => placementOrder(x.a, y.a));

  /** Highest ground-floor seat in this slot held by someone who does not need it. */
  const displaceable = (slot: Slot) => {
    for (let n = Math.min(slot.cs.groundFloorSeats, slot.used); n >= 1; n--) {
      const h = slot.groundFloor.get(n);
      if (h && !h.accessible) return n;
    }
    return null;
  };

  const fits = (slot: Slot, a: ApplicantInput) => {
    if (slot.used >= slot.cs.seats) return false; // no free seat at all
    if (a.needsScribe && slot.scribesUsed >= slot.cs.scribeSlots) return false;
    if (a.needsGroundFloor || a.needsScribe) return slot.used < slot.cs.groundFloorSeats || displaceable(slot) !== null;
    return true;
  };
  const freeOfKind = (slot: Slot, a: ApplicantInput) =>
    a.needsGroundFloor || a.needsScribe ? Math.max(0, slot.cs.groundFloorSeats - slot.used) : slot.cs.seats - slot.used;

  function best(district: string, a: ApplicantInput, shift: number | null): Slot | null {
    let found: Slot | null = null;
    let foundFree = -1;
    let foundAll = -1;
    for (const slot of byDistrict.get(district) ?? []) {
      if (shift !== null && slot.cs.shift !== shift) continue;
      if (!fits(slot, a)) continue;
      const free = freeOfKind(slot, a);
      const all = slot.cs.seats - slot.used;
      // Most free seats of the kind needed; then most free seats; ties: earlier slot wins.
      if (free > foundFree || (free === foundFree && all > foundAll)) {
        found = slot;
        foundFree = free;
        foundAll = all;
      }
    }
    return found;
  }

  const moves: Move[] = [];
  const unplaced: { applicantId: string; reason: string }[] = [];
  for (const { a, from } of ordered) {
    let slot: Slot | null = null;
    let rank: number | null = null;
    const districts = [...a.districtPrefs, ...districtOrder.filter((d) => !a.districtPrefs.includes(d))];
    for (let i = 0; i < districts.length && !slot; i++) {
      slot = best(districts[i], a, from.shift) ?? best(districts[i], a, null);
      if (slot && i < a.districtPrefs.length) rank = i + 1;
    }
    if (!slot) {
      unplaced.push({
        applicantId: a.id,
        reason: a.needsScribe ? 'no free ground-floor seat with a scribe slot in any district' : a.needsGroundFloor ? 'no ground-floor seat can be freed in any district' : 'no free seat in any district',
      });
      continue;
    }

    const needsGf = a.needsGroundFloor || a.needsScribe;
    let seatNumber: number;
    if (needsGf && slot.used >= slot.cs.groundFloorSeats) {
      // Rule 5: free a ground-floor seat by renumbering its holder within the same centre/shift.
      seatNumber = displaceable(slot)!;
      const holder = slot.groundFloor.get(seatNumber)!;
      const held = seatOf.get(holder.applicantId)!;
      slot.used += 1;
      const renumbered: Placement = { ...held, seatNumber: slot.used };
      seatOf.set(holder.applicantId, renumbered);
      moves.push({ applicantId: holder.applicantId, kind: 'SEAT_RENUMBERED', from: { centreId: held.centreId, shift: held.shift, seatNumber }, to: renumbered });
    } else {
      slot.used += 1;
      seatNumber = slot.used;
    }
    if (a.needsScribe) slot.scribesUsed++;
    if (seatNumber <= slot.cs.groundFloorSeats) slot.groundFloor.set(seatNumber, { applicantId: a.id, accessible: needsGf });
    const to: Placement = {
      applicantId: a.id,
      centreId: slot.cs.centreId,
      shift: slot.cs.shift,
      seatNumber,
      districtCode: slot.cs.districtCode,
      preferenceRank: rank,
      needsGroundFloor: needsGf,
      needsScribe: a.needsScribe,
    };
    seatOf.set(a.id, to);
    moves.push({ applicantId: a.id, kind: 'CENTRE_CANCELLED', from: { centreId: from.centreId, shift: from.shift, seatNumber: from.seatNumber }, to });
  }

  // A candidate renumbered first and later... cannot be moved twice: only non-accessibility
  // holders are renumbered, and the renumbered seat is above the ground floor.
  return { ok: unplaced.length === 0, moves, unplaced, placements: [...seatOf.values()] };
}
