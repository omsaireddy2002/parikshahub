import { now, verifyHmacSha256, type ApplicationSubmittedV1, type EventEnvelope } from '@pariksha/shared';
import { EXAM_FEE, type PaymentsConfig } from './config';
import type { Db, Tx } from './db';
import { applyCapture, emitFeeSettled, markOrderFailed } from './fee-state';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ApplicationSubmitted consumer: create the applicant's single exam fee.
 * The unique (applicant_id, purpose) constraint plus skipDuplicates means a
 * redelivered event cannot create a second fee. Waived applicants never touch
 * the gateway: their fee is WAIVED at once and FeeSettled is emitted in the
 * same transaction.
 */
export async function onApplicationSubmitted(event: EventEnvelope, tx: Tx, config: PaymentsConfig): Promise<void> {
  if (event.version !== 1) throw new Error(`unsupported ApplicationSubmitted version ${event.version}`);
  const p = event.payload as ApplicationSubmittedV1;
  const at = now();
  const { count } = await tx.fee.createMany({
    data: [
      {
        applicantId: p.applicationId,
        purpose: EXAM_FEE,
        amountPaise: config.examFeePaise,
        status: p.feeWaiver ? 'WAIVED' : 'PENDING',
        settledAt: p.feeWaiver ? at : null,
        createdAt: at,
      },
    ],
    skipDuplicates: true,
  });
  if (count === 1 && p.feeWaiver) {
    const fee = await tx.fee.findUniqueOrThrow({ where: { applicantId_purpose_reference: { applicantId: p.applicationId, purpose: EXAM_FEE, reference: '' } } });
    await emitFeeSettled(tx, fee, 'WAIVED', null, at);
  }
}

export interface GatewayCallbackBody {
  event: 'payment.captured' | 'payment.failed';
  merchantOrderId: string;
  gatewayOrderId?: string;
  gatewayTxnId?: string;
  amountPaise?: number;
}

/**
 * Gateway callback: verify, record, apply.
 *  - Every callback is stored raw first (even bad signatures, even
 *    duplicates), in its own write, so the audit trail survives a failure
 *    while applying it.
 *  - Bad signature -> rejected, nothing applied.
 *  - The gateway transaction id is the idempotency key: applyCapture turns a
 *    repeat of the same capture into 'duplicate'.
 */
export async function handleGatewayCallback(
  db: Db,
  config: PaymentsConfig,
  rawBody: string,
  signature: string | undefined,
  body: unknown,
): Promise<{ httpStatus: number; outcome: string }> {
  const valid = verifyHmacSha256(config.gatewayHmacSecret, rawBody, signature);
  const b = (valid ? body : {}) as Partial<GatewayCallbackBody>;
  const record = await db.gatewayCallback.create({
    data: {
      signatureValid: valid,
      rawBody,
      eventType: typeof b.event === 'string' ? b.event : null,
      merchantOrderId: typeof b.merchantOrderId === 'string' ? b.merchantOrderId : null,
      gatewayTxnId: typeof b.gatewayTxnId === 'string' ? b.gatewayTxnId : null,
      outcome: valid ? null : 'rejected_bad_signature',
    },
  });
  if (!valid) return { httpStatus: 401, outcome: 'rejected_bad_signature' };

  let outcome: string;
  if (typeof b.merchantOrderId !== 'string' || !UUID.test(b.merchantOrderId)) {
    outcome = 'unknown_order';
  } else if (b.event === 'payment.captured' && typeof b.gatewayTxnId === 'string' && typeof b.amountPaise === 'number') {
    const input = { merchantOrderId: b.merchantOrderId, gatewayTxnId: b.gatewayTxnId, amountPaise: b.amountPaise, source: 'callback' as const };
    outcome = await db.$transaction((tx) => applyCapture(tx, input), { maxWait: 10_000 });
  } else if (b.event === 'payment.failed') {
    const orderId = b.merchantOrderId;
    outcome = (await db.$transaction((tx) => markOrderFailed(tx, orderId), { maxWait: 10_000 })) ? 'order_failed' : 'no_change';
  } else {
    outcome = 'ignored_malformed';
  }
  await db.gatewayCallback.update({ where: { id: record.id }, data: { outcome } });
  // 200 even for duplicates: the gateway should stop retrying a callback we have.
  return { httpStatus: 200, outcome };
}

/** What the applicant (and helpdesk) sees about their fee. */
export async function feeView(db: Db, applicantId: string) {
  // Both reads from ONE snapshot (repeatable read). Read separately, a callback
  // applied between them showed "2 callbacks processed" next to a fee still
  // PENDING: the cause of a rare test failure that once looked unexplained.
  const read = await db.$transaction(
    async (tx) => {
      const fee = await tx.fee.findUnique({
        where: { applicantId_purpose_reference: { applicantId, purpose: EXAM_FEE, reference: '' } },
        include: { orders: { orderBy: { createdAt: 'asc' } }, refunds: { orderBy: { createdAt: 'asc' } } },
      });
      if (!fee) return null;
      const callbackCounts = await tx.gatewayCallback.groupBy({
        by: ['merchantOrderId'],
        // Count callbacks that have been fully applied (outcome set), not merely received.
        where: { merchantOrderId: { in: fee.orders.map((o) => o.id) }, signatureValid: true, outcome: { not: null } },
        _count: true,
      });
      return { fee, callbackCounts };
    },
    { isolationLevel: 'RepeatableRead' },
  );
  if (!read) return null;
  const { fee, callbackCounts } = read;
  const callbacks = new Map(callbackCounts.map((c) => [c.merchantOrderId, c._count]));
  return {
    applicantId: fee.applicantId,
    purpose: fee.purpose,
    amountPaise: fee.amountPaise,
    status: fee.status,
    paidOrderId: fee.paidOrderId,
    settledAt: fee.settledAt?.toISOString() ?? null,
    orders: fee.orders.map((o) => ({
      merchantOrderId: o.id,
      gatewayOrderId: o.gatewayOrderId,
      status: o.status,
      gatewayTxnId: o.gatewayTxnId,
      createdAt: o.createdAt.toISOString(),
      callbacksProcessed: callbacks.get(o.id) ?? 0,
    })),
    refunds: fee.refunds.map((r) => ({
      gatewayTxnId: r.gatewayTxnId,
      merchantOrderId: r.orderId,
      amountPaise: r.amountPaise,
      status: r.status,
      reason: r.reason,
    })),
  };
}
