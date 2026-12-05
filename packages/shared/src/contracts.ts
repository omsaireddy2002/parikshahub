/**
 * Event contracts shared by producers and consumers. Each payload type is
 * versioned: a breaking change adds a new version (V2) instead of editing V1.
 * The full catalogue is in docs/events.md.
 *
 * Events carry IDs and facts, not personal details: consumers that need more
 * ask the owner, so personal data stays in the service that owns it.
 */

export const EVENT_TYPES = {
  ApplicationSubmitted: 'ApplicationSubmitted',
  FeeSettled: 'FeeSettled',
  AllocationCompleted: 'AllocationCompleted',
  AdmitCardIssued: 'AdmitCardIssued',
  AdmitCardWithdrawn: 'AdmitCardWithdrawn',
} as const;

/** allocation -> payments. An application was submitted and needs a fee record. */
export interface ApplicationSubmittedV1 {
  applicationId: string;
  feeWaiver: boolean;
  submittedAt: string; // ISO, from the controllable clock
}

/** payments -> allocation. The exam fee is settled; the applicant may be allocated. */
export interface FeeSettledV1 {
  applicantId: string;
  purpose: 'EXAM_FEE';
  status: 'PAID' | 'WAIVED';
  amountPaise: number; // 0 when waived
  gatewayTxnId: string | null;
  settledAt: string; // ISO
}

/**
 * allocation -> (admit cards, notifications: to come). A seat allocation run
 * finished and is now the ACTIVE allocation. Seats are read from allocation's
 * API; the event carries the hashes so anyone can verify a re-run matches.
 */
export interface AllocationCompletedV1 {
  runId: string;
  inputHash: string; // sha256 of the snapshot (eligible applicants + centre capacities)
  resultHash: string; // sha256 of the sorted (applicantId, centreId, shift, seatNumber) list
  eligibleCount: number;
  allocatedCount: number;
  outsidePreferenceCount: number;
  accessibilityCount: number;
  completedAt: string; // ISO
}

/**
 * allocation -> (notifications: to come). A candidate's admit card PDF is
 * ready. previousVersion is set when this card replaces an earlier one (photo
 * change, moved seat): the earlier version is now invalid everywhere.
 */
export interface AdmitCardIssuedV1 {
  cardId: string;
  applicantId: string;
  version: number;
  previousVersion: number | null;
  runId: string;
  centreId: string;
  shift: number;
  issuedAt: string; // ISO
}

/** allocation -> (notifications). A candidate no longer has a seat, so their card is withdrawn. */
export interface AdmitCardWithdrawnV1 {
  cardId: string;
  applicantId: string;
  version: number;
  reason: string;
  withdrawnAt: string; // ISO
}
