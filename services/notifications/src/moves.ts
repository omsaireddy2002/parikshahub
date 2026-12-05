import { currentTraceId, newTraceId, now, type CandidatesMovedV1, type EventEnvelope } from '@pariksha/shared';
import type { NotificationsConfig } from './config';
import type { Tx } from './db';
import { enqueueSends, type NotificationQueues } from './queues';
import { primaryChannel } from './routing';

/**
 * A centre was cancelled (Scenario 3): tell each moved candidate their new
 * centre, once. One notification per candidate, per cancellation, per channel
 * (the same unique key as results: revision_id holds the cancellation id), so
 * a redelivered event, a second batch containing the same candidate, or a
 * fallback never sends twice on a channel. Same channels, limits, receipts and
 * fallbacks as result notifications.
 */
export async function onCandidatesMoved(event: EventEnvelope, tx: Tx, deps: { queues: NotificationQueues; config: NotificationsConfig }) {
  if (event.version !== 1) throw new Error(`unsupported CandidatesMoved version ${event.version}`);
  const p = event.payload as CandidatesMovedV1;
  if (p.moves.length === 0) return;
  const at = now();
  const text = (m: CandidatesMovedV1['moves'][number]) =>
    m.kind === 'CENTRE_CANCELLED'
      ? `Saptagiri Recruitment Board: your exam centre ${m.from.centreId} is cancelled. New centre: ${m.to.centreName} (${m.to.centreId}), shift ${m.to.shift}, seat ${m.to.seatNumber}. Download your new admit card; the old one is no longer valid. Roll ${m.rollNumber}.`
      : `Saptagiri Recruitment Board: your seat number changed to ${m.to.seatNumber} (same centre ${m.to.centreId}, same shift ${m.to.shift}). Download your new admit card; the old one is no longer valid. Roll ${m.rollNumber}.`;
  const rows = p.moves.map((m) => ({ ...m, channel: primaryChannel(m.applicantId, deps.config.smsShare), message: text(m) }));
  const created = await tx.$queryRaw<{ id: string; channel: 'SMS' | 'WHATSAPP' }[]>`
    INSERT INTO notifications (id, candidate_id, roll_number, kind, revision_id, revision_no, message, channel, purpose, status, queued_at)
    SELECT gen_random_uuid(), c, r, 'CENTRE_CHANGE', ${p.cancellationId}::uuid, 0, msg, ch::"Channel", 'PRIMARY', 'QUEUED'::"NotificationStatus", ${at}
      FROM unnest(${rows.map((x) => x.applicantId)}::uuid[], ${rows.map((x) => x.rollNumber)}::text[],
                  ${rows.map((x) => x.message)}::text[], ${rows.map((x) => x.channel)}::text[]) AS t(c, r, msg, ch)
    ON CONFLICT (candidate_id, revision_id, channel) DO NOTHING
    RETURNING id::text, channel::text AS channel`;
  return async () => {
    const traceId = currentTraceId() ?? newTraceId();
    await enqueueSends(deps.queues, 'SMS', created.filter((c) => c.channel === 'SMS').map((c) => c.id), traceId);
    await enqueueSends(deps.queues, 'WHATSAPP', created.filter((c) => c.channel === 'WHATSAPP').map((c) => c.id), traceId);
  };
}
