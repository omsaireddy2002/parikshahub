import { randomUUID } from 'node:crypto';
import { now } from './clock';
import { currentTraceId, newTraceId } from './trace';

/**
 * Every event on the broker is wrapped in this envelope.
 *
 * - eventId:    unique per event; consumers use it to ignore duplicates.
 * - type:       what happened, e.g. "payment.confirmed".
 * - version:    shape of `payload` for this type. Consumers check it, so old and
 *               new versions of an event can be in flight at the same time.
 * - occurredAt: when it happened, from the controllable clock (ISO string).
 * - traceId:    the trace of the request/job that caused it.
 * - producer:   the service that owns the data and emitted the event.
 */
export interface EventEnvelope<TPayload = unknown> {
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  traceId: string;
  producer: string;
  payload: TPayload;
}

export function createEvent<TPayload>(input: {
  type: string;
  version: number;
  producer: string;
  payload: TPayload;
  traceId?: string;
}): EventEnvelope<TPayload> {
  return {
    eventId: randomUUID(),
    type: input.type,
    version: input.version,
    occurredAt: now().toISOString(),
    traceId: input.traceId ?? currentTraceId() ?? newTraceId(),
    producer: input.producer,
    payload: input.payload,
  };
}
