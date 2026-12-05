import { UnrecoverableError } from 'bullmq';
import { logger, newTraceId, now, verifyHmacSha256 } from '@pariksha/shared';
import type { NotificationsConfig } from './config';
import type { Db } from './db';
import { enqueueSends, type NotificationQueues } from './queues';
import { VendorRejected, type VendorClient } from './vendors';

/**
 * Sending, receipts and fallback (Scenario 13, invariant 9).
 *
 *  send       QUEUED -> SENT once the vendor accepts. The idempotency key is
 *             the notification id, so a retry the vendor already accepted is
 *             answered with the same message id and nothing is sent twice.
 *             429 from the vendor = back-pressure: the job is retried later.
 *  receipt    SENT/PRESUMED_DROPPED -> DELIVERED.
 *  sweep      SMS SENT with no receipt after the SMS timeout -> PRESUMED_DROPPED,
 *             and a WhatsApp FALLBACK notification is created. An SMS is never
 *             re-sent: the vendor drops silently, so a resend could deliver twice.
 *             WhatsApp SENT with no receipt after the (longer) WhatsApp timeout ->
 *             PRESUMED_DROPPED; if the candidate has not tried SMS yet, an SMS
 *             FALLBACK is created; otherwise they are reported as unreached.
 * The unique (candidate, revision, channel) makes every step safe to repeat.
 */

export async function sendNotification(db: Db, vendor: VendorClient, config: NotificationsConfig, notificationId: string) {
  const n = await db.notification.findUnique({ where: { id: notificationId } });
  if (!n || n.status !== 'QUEUED') return 'skipped';
  try {
    const { messageId } = await vendor.send(n.channel, {
      idempotencyKey: n.id,
      to: `candidate:${n.rollNumber}`, // phone numbers are not modelled (no personal data in this repo)
      text: n.message ?? `Saptagiri Recruitment Board: your result (revision ${n.revisionNo}) is published. Roll ${n.rollNumber}.`,
      receiptUrl: `${config.receiptBaseUrl}/vendors/${n.channel.toLowerCase()}/receipts`,
    });
    await db.notification.updateMany({
      where: { id: n.id, status: 'QUEUED' },
      data: { status: 'SENT', vendorMessageId: messageId, sentAt: now(), attempts: { increment: 1 } },
    });
    return 'sent';
  } catch (err) {
    await db.notification.updateMany({ where: { id: n.id, status: 'QUEUED' }, data: { attempts: { increment: 1 }, lastError: (err as Error).message.slice(0, 300) } });
    if (err instanceof VendorRejected) {
      await db.notification.updateMany({ where: { id: n.id, status: 'QUEUED' }, data: { status: 'FAILED' } });
      throw new UnrecoverableError((err as Error).message);
    }
    throw err; // rate limited or vendor error: BullMQ retries with back-off
  }
}

export interface Receipt {
  messageId: string;
  idempotencyKey: string;
  status: 'DELIVERED';
  deliveredAt: string;
}

/**
 * A vendor's delivery receipt (signed by the vendor). A late receipt still counts.
 * It may also arrive BEFORE the sender has recorded SENT (the vendor answered,
 * but our update was slow): a receipt proves the message was sent, so a QUEUED
 * notification becomes DELIVERED too, and the sender's later "QUEUED -> SENT"
 * update then matches nothing. Losing such a receipt would cause a needless fallback.
 */
export async function handleReceipt(db: Db, config: NotificationsConfig, raw: string, signature: string | undefined, body: Receipt) {
  if (!verifyHmacSha256(config.vendorSecret, raw, signature)) return { status: 401, outcome: 'bad signature' };
  const at = now();
  const { count } = await db.notification.updateMany({
    where: {
      id: body.idempotencyKey,
      status: { in: ['QUEUED', 'SENT', 'PRESUMED_DROPPED'] },
      OR: [{ vendorMessageId: body.messageId }, { vendorMessageId: null }],
    },
    data: { status: 'DELIVERED', vendorMessageId: body.messageId, deliveredAt: at },
  });
  // A receipt for a message not yet marked SENT: record when it went out as well.
  if (count === 1) await db.notification.updateMany({ where: { id: body.idempotencyKey, sentAt: null }, data: { sentAt: at } });
  return { status: 200, outcome: count === 1 ? 'delivered' : 'no_change' };
}

/** Run the timeout rules once (every few seconds, by one worker). */
export async function sweepReceipts(db: Db, queues: NotificationQueues, config: NotificationsConfig) {
  const t = now().getTime();
  const smsCutoff = new Date(t - config.smsReceiptTimeoutMs);
  const waCutoff = new Date(t - config.whatsappReceiptTimeoutMs);
  const traceId = newTraceId();

  // 1. SMS with no receipt: presumed dropped; WhatsApp fallback (never an SMS resend).
  const droppedSms = await db.$queryRaw<FallbackSource[]>`
    UPDATE notifications SET status = 'PRESUMED_DROPPED'
     WHERE channel = 'SMS' AND status = 'SENT' AND sent_at < ${smsCutoff}
    RETURNING candidate_id::text, roll_number, kind, revision_id::text, revision_no, message`;
  const waFallbacks = await createFallbacks(db, droppedSms, 'WHATSAPP');
  await enqueueSends(queues, 'WHATSAPP', waFallbacks, traceId);

  // 2. WhatsApp with no receipt after its longer wait: try SMS if not tried yet, else unreached.
  const droppedWa = await db.$queryRaw<FallbackSource[]>`
    UPDATE notifications SET status = 'PRESUMED_DROPPED'
     WHERE channel = 'WHATSAPP' AND status = 'SENT' AND sent_at < ${waCutoff}
    RETURNING candidate_id::text, roll_number, kind, revision_id::text, revision_no, message`;
  const smsFallbacks = await createFallbacks(db, droppedWa, 'SMS');
  await enqueueSends(queues, 'SMS', smsFallbacks, traceId);

  if (droppedSms.length + droppedWa.length > 0) {
    logger.warn('notifications without receipt', { smsPresumedDropped: droppedSms.length, whatsappFallbacks: waFallbacks.length, whatsappPresumedDropped: droppedWa.length, smsFallbacks: smsFallbacks.length });
  }
  return { smsPresumedDropped: droppedSms.length, whatsappFallbacks: waFallbacks.length, whatsappPresumedDropped: droppedWa.length, smsFallbacks: smsFallbacks.length };
}

/** Create the other-channel notification for each candidate (if it does not exist: unique key). */
type FallbackSource = { candidate_id: string; roll_number: string; kind: string; revision_id: string; revision_no: number; message: string | null };

async function createFallbacks(db: Db, rows: FallbackSource[], channel: 'SMS' | 'WHATSAPP') {
  if (rows.length === 0) return [];
  const created = await db.$queryRaw<{ id: string }[]>`
    INSERT INTO notifications (id, candidate_id, roll_number, kind, revision_id, revision_no, message, channel, purpose, status, queued_at)
    SELECT gen_random_uuid(), c, r, k, rev, no, msg, ${channel}::"Channel", 'FALLBACK', 'QUEUED'::"NotificationStatus", ${now()}
      FROM unnest(${rows.map((x) => x.candidate_id)}::uuid[], ${rows.map((x) => x.roll_number)}::text[], ${rows.map((x) => x.kind)}::text[],
                  ${rows.map((x) => x.revision_id)}::uuid[], ${rows.map((x) => x.revision_no)}::int[], ${rows.map((x) => x.message)}::text[])
           AS t(c, r, k, rev, no, msg)
    ON CONFLICT (candidate_id, revision_id, channel) DO NOTHING
    RETURNING id::text`;
  return created.map((c) => c.id);
}

/** sent / delivered / fallback / unreached, per channel and per candidate, for a revision. */
export async function notificationReport(db: Db, revisionId: string) {
  const byChannel = await db.$queryRaw<{ channel: string; purpose: string; status: string; n: number }[]>`
    SELECT channel::text, purpose, status::text, count(*)::int AS n FROM notifications WHERE revision_id = ${revisionId}::uuid
     GROUP BY channel, purpose, status ORDER BY channel, purpose, status`;
  const [cand] = await db.$queryRaw<{ total: number; reached: number; pending: number; unreached: number }[]>`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE delivered)::int AS reached,
           count(*) FILTER (WHERE NOT delivered AND open)::int AS pending,
           count(*) FILTER (WHERE NOT delivered AND NOT open)::int AS unreached
      FROM (SELECT candidate_id,
                   bool_or(status = 'DELIVERED') AS delivered,
                   bool_or(status IN ('QUEUED', 'SENT')) AS open
              FROM notifications WHERE revision_id = ${revisionId}::uuid GROUP BY candidate_id) c`;
  const unreachedSample = await db.$queryRaw<{ roll_number: string }[]>`
    SELECT roll_number FROM notifications WHERE revision_id = ${revisionId}::uuid
     GROUP BY candidate_id, roll_number
    HAVING NOT bool_or(status = 'DELIVERED') AND NOT bool_or(status IN ('QUEUED', 'SENT')) LIMIT 50`;
  return { revisionId, candidates: cand, byChannel, unreached: unreachedSample.map((r) => r.roll_number) };
}
