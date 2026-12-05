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
  SeatsAssigned: 'SeatsAssigned',
  KeyRevised: 'KeyRevised',
  ShiftRescored: 'ShiftRescored',
  NormalisationCompleted: 'NormalisationCompleted',
  CandidatesRegistered: 'CandidatesRegistered',
  ResultPublished: 'ResultPublished',
  AlertRaised: 'AlertRaised',
  CandidatesMoved: 'CandidatesMoved',
  ObjectionFiled: 'ObjectionFiled',
  ObjectionPaid: 'ObjectionPaid',
  ObjectionDecided: 'ObjectionDecided',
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

/**
 * allocation -> scoring. The roster of an allocation run that just became
 * ACTIVE, split into batches of about 1,000 seats so no single message is
 * huge. Scoring keeps its own roster from these (it never reads allocation's
 * database). A run's roster is complete once all batchCount batches arrived.
 * Each assignment is a compact tuple: [applicantId, centreId, shift, seatNumber].
 */
export interface SeatsAssignedV1 {
  runId: string;
  runCompletedAt: string; // ISO; orders rosters of different runs
  batchNo: number; // 0-based
  batchCount: number;
  assignments: [string, string, number, number][];
}

/** scoring -> scoring (process manager). A new answer key version was published for a shift. */
export interface KeyRevisedV1 {
  keyVersionId: string;
  shift: number;
  version: number;
  status: 'PROVISIONAL' | 'FINAL';
  previousKeyVersionId: string | null;
  reason: string;
  publishedAt: string;
}

/** scoring -> scoring (process manager). Every scorable sheet of the shift is scored against keyVersionId. */
export interface ShiftRescoredV1 {
  processId: string;
  keyVersionId: string;
  shift: number;
  sheetsScored: number;
}

/**
 * scoring -> results. A new normalisation version exists. Its ~9 lakh marks
 * are NOT in the event: they are in a gzipped NDJSON snapshot in object
 * storage (snapshotKey), whose sha256 the consumer checks before importing.
 * One line per candidate:
 *   {"applicantId","shift","rawQuarters","normalisedHundredths","wrong","sheetId"}
 */
export interface NormalisationCompletedV1 {
  normalisationVersionId: string;
  version: number;
  keyVersionIds: Record<string, string>; // shift -> key version used
  candidates: number;
  snapshotBucket: string;
  snapshotKey: string;
  snapshotSha256: string;
  completedAt: string;
}

/**
 * allocation -> results. Personal details results needs for merit and display
 * (name, date of birth, roll number). A dedicated event, sent only to results,
 * so payments (which consumes ApplicationSubmitted) never receives them.
 * Batched: 1 candidate per API submission, up to 1,000 per event for bulk data.
 */
export interface CandidatesRegisteredV1 {
  candidates: { applicantId: string; rollNumber: string; name: string; dateOfBirth: string }[]; // dateOfBirth YYYY-MM-DD
}

/** results -> (departments, notifications: to come). A result revision went live. */
export interface ResultPublishedV1 {
  publicationId: string;
  revisionId: string;
  revisionNo: number;
  normalisationVersionId: string;
  liveFrom: string;
  reason: string;
  candidates: number;
  /**
   * Every candidate's line of this revision (gzipped NDJSON, one MeritRow per
   * line) in object storage, with its checksum: consumers that need the whole
   * list (notifications, departments) read it from there, not from the event.
   * Added fields (non-breaking, so still version 1).
   */
  archiveBucket: string;
  archiveKey: string;
  rowsSha256: string;
}

/**
 * any service -> notifications. Something a person must look at (Scenario 16:
 * "someone is told"). Recorded and shown to the relevant role; also logged at
 * error level with the trace id by the service that raised it.
 */
export interface AlertRaisedV1 {
  alertType: 'CORRUPT_SHEET' | 'DEPARTMENT_DELIVERY_FAILED' | string;
  severity: 'error' | 'warning';
  /** Which role should see it (e.g. SCANNING_OPERATOR). */
  audience: string;
  message: string;
  details: Record<string, unknown>;
  raisedAt: string;
}

/**
 * allocation -> notifications. A centre (or one of its shifts) was cancelled and
 * these candidates have a new seat (Scenario 3). Up to 1,000 moves per event;
 * every event of one cancellation carries the same cancellationId.
 */
export interface CandidatesMovedV1 {
  cancellationId: string;
  runId: string;
  centreId: string;
  shift: number | null; // null = every shift
  reason: string;
  batchNo: number;
  batchCount: number;
  moves: {
    applicantId: string;
    rollNumber: string;
    kind: 'CENTRE_CANCELLED' | 'SEAT_RENUMBERED';
    from: { centreId: string; shift: number; seatNumber: number };
    to: { centreId: string; centreName: string; districtCode: string; shift: number; seatNumber: number };
  }[];
}

/**
 * scoring -> payments. A candidate objected to questions of their shift's
 * provisional key (Scenario 9). Payments creates one ₹100 fee per question
 * (reference "{keyVersionId}:{question}"). Only questions newly filed are listed.
 */
export interface ObjectionFiledV1 {
  applicantId: string;
  keyVersionId: string;
  shift: number;
  questions: number[];
  filedAt: string;
}

/**
 * payments -> scoring. An objection fee was paid. A separate type from
 * FeeSettled on purpose: FeeSettled means "exam fee paid, make the applicant
 * eligible", and no consumer must mistake an objection for that.
 */
export interface ObjectionPaidV1 {
  applicantId: string;
  keyVersionId: string;
  question: number;
  amountPaise: number;
  gatewayTxnId: string;
  paidAt: string;
}

/**
 * scoring -> payments. The subject expert decided one question; the decision
 * applies to every objection on it. UPHELD: every paid objection is refunded
 * exactly once. REJECTED: nothing is refunded. Decisions are final.
 */
export interface ObjectionDecidedV1 {
  keyVersionId: string;
  shift: number;
  question: number;
  decision: 'UPHELD' | 'REJECTED';
  decidedAt: string;
}
