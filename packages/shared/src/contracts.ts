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
