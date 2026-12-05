/**
 * Who listens to which event.
 *
 * Each consuming service has one inbox queue for events ("<service>.events").
 * The outbox relay of the producing service copies every event into the inbox
 * of every subscriber listed here. Adding a consumer is a one-line change and
 * needs no change in the producer's code.
 */

export type ServiceName = 'payments' | 'allocation' | 'scoring' | 'results' | 'notifications';

export function eventQueueName(service: ServiceName): string {
  return `${service}.events`;
}

export const SUBSCRIPTIONS: Record<string, ServiceName[]> = {
  // Foundation smoke test: proves the outbox -> relay -> queue -> consumer path.
  'system.ping': ['payments', 'allocation', 'scoring'],
  ApplicationSubmitted: ['payments'], // payments creates the fee record
  FeeSettled: ['allocation'], // allocation marks the application eligible
  AllocationCompleted: ['allocation'], // allocation's own worker creates the admit cards for the new run
  AdmitCardIssued: [], // notifications will subscribe (to come)
  AdmitCardWithdrawn: [], // notifications will subscribe (to come)
  SeatsAssigned: ['scoring'], // scoring keeps its own roster (who sits which shift)
  KeyRevised: ['scoring'], // the re-scoring process manager starts a process
  ShiftRescored: ['scoring'], // the process manager moves on to normalisation
  NormalisationCompleted: ['results'], // results imports the version's marks snapshot
  CandidatesRegistered: ['results'], // names, dates of birth and roll numbers for merit and lookups
  ResultPublished: ['notifications'], // candidate SMS/WhatsApp and department webhooks
  AlertRaised: ['notifications'], // recorded and shown to the right role
  CandidatesMoved: ['notifications'], // a centre was cancelled: tell each moved candidate once
  ObjectionFiled: ['payments'], // one ₹100 fee per question objected to
  ObjectionPaid: ['scoring'], // the objection counts once paid
  ObjectionDecided: ['payments'], // upheld: refund every paid objection on that question, once
};

export function subscriberQueues(eventType: string, subscriptions = SUBSCRIPTIONS): string[] {
  return (subscriptions[eventType] ?? []).map(eventQueueName);
}
