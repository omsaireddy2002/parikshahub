import { EVENT_TYPES, createEvent, logger, now, writeOutbox, type FeeSettledV1, type ObjectionPaidV1 } from '@pariksha/shared';
import type { Fee, FeeStatus } from '../generated/prisma';
import type { Tx } from './db';

/**
 * The fee state machine and the two things that change it: a capture
 * (money taken) and an order failing. Everything here runs inside a
 * transaction that holds the fee's row lock, so for one applicant these steps
 * happen one at a time, never interleaved.
 */

/** Allowed fee transitions. Anything not listed is refused. */
const FEE_TRANSITIONS: Record<FeeStatus, FeeStatus[]> = {
  PENDING: ['PAID', 'FAILED'],
  // PAID from FAILED: the gateway's status said the order failed, but then a
  // signed capture arrived. Money was taken once, so we keep it.
  FAILED: ['PENDING', 'PAID'],
  PAID: [],
  WAIVED: [],
};

/**
 * Move a fee to `to` only if its current status allows it. This is a
 * conditional UPDATE (... WHERE status IN (allowed sources)), so a duplicate
 * or out-of-order request simply changes nothing. Returns true if it moved.
 */
export async function transitionFee(tx: Tx, feeId: string, to: FeeStatus, data: Partial<Fee> = {}): Promise<boolean> {
  const from = (Object.keys(FEE_TRANSITIONS) as FeeStatus[]).filter((s) => FEE_TRANSITIONS[s].includes(to));
  const { count } = await tx.fee.updateMany({ where: { id: feeId, status: { in: from } }, data: { ...data, status: to } });
  return count === 1;
}

/** Lock the fee row until the transaction ends (SELECT ... FOR UPDATE) and return it. */
export async function lockFee(tx: Tx, feeId: string): Promise<Fee> {
  await tx.$queryRaw`SELECT id FROM fees WHERE id = ${feeId}::uuid FOR UPDATE`;
  return tx.fee.findUniqueOrThrow({ where: { id: feeId } });
}

/**
 * Write the settlement event to the outbox, in the same transaction as the status change:
 * FeeSettled for the exam fee (allocation makes the applicant eligible), ObjectionPaid for an
 * objection (scoring counts it). Separate types, so no consumer can mistake one for the other.
 */
export async function emitFeeSettled(tx: Tx, fee: Fee, status: 'PAID' | 'WAIVED', gatewayTxnId: string | null, settledAt: Date) {
  if (fee.purpose === 'OBJECTION') {
    const [keyVersionId, question] = fee.reference.split(':');
    const paid: ObjectionPaidV1 = { applicantId: fee.applicantId, keyVersionId, question: Number(question), amountPaise: fee.amountPaise, gatewayTxnId: gatewayTxnId ?? '', paidAt: settledAt.toISOString() };
    await writeOutbox(tx, createEvent({ type: EVENT_TYPES.ObjectionPaid, version: 1, producer: 'payments', payload: paid }));
    return;
  }
  const payload: FeeSettledV1 = {
    applicantId: fee.applicantId,
    purpose: 'EXAM_FEE',
    status,
    amountPaise: status === 'WAIVED' ? 0 : fee.amountPaise,
    gatewayTxnId,
    settledAt: settledAt.toISOString(),
  };
  await writeOutbox(tx, createEvent({ type: EVENT_TYPES.FeeSettled, version: 1, producer: 'payments', payload }));
}

export type CaptureOutcome =
  | 'settled' // this capture paid the fee
  | 'duplicate' // we already applied this exact capture
  | 'refund_requested' // the fee was already paid/waived: this extra charge will be refunded
  | 'amount_mismatch' // captured amount differs from the order: left for a human
  | 'unknown_order';

/**
 * Apply "the gateway captured money for this order". Called from the callback
 * endpoint, from reconciliation and from the pay flow; all three go through
 * here, so they cannot disagree about what a capture means.
 *
 * Safe to call any number of times, in any order, concurrently:
 *  1. lock the fee row first, so concurrent calls for one applicant queue up;
 *  2. re-read the order under the lock;
 *  3. same transaction id already applied -> duplicate, change nothing;
 *  4. otherwise mark the order CAPTURED, then either settle the fee (if it is
 *     still unpaid) or record a refund for this extra charge (unique per
 *     transaction id, so at most one refund per charge).
 */
export async function applyCapture(
  tx: Tx,
  input: { merchantOrderId: string; gatewayTxnId: string; amountPaise: number; source: 'callback' | 'status_query' },
): Promise<CaptureOutcome> {
  const found = await tx.gatewayOrder.findUnique({ where: { id: input.merchantOrderId } });
  if (!found) {
    logger.error('capture for unknown order: needs manual review', input);
    return 'unknown_order';
  }
  const fee = await lockFee(tx, found.feeId);
  const order = await tx.gatewayOrder.findUniqueOrThrow({ where: { id: found.id } });

  if (input.amountPaise !== order.amountPaise) {
    logger.error('captured amount does not match order: needs manual review', { ...input, expected: order.amountPaise });
    return 'amount_mismatch';
  }

  if (order.status === 'CAPTURED') {
    if (order.gatewayTxnId === input.gatewayTxnId) return 'duplicate';
    // A second, different transaction on an order we already captured: an extra charge.
    await requestRefund(tx, fee, order.id, input.gatewayTxnId, 'second capture on the same order');
    return 'refund_requested';
  }

  const capturedAt = now();
  await tx.gatewayOrder.update({
    where: { id: order.id },
    data: { status: 'CAPTURED', gatewayTxnId: input.gatewayTxnId, capturedAt },
  });

  const settled = await transitionFee(tx, fee.id, 'PAID', {
    paidOrderId: order.id,
    gatewayTxnId: input.gatewayTxnId,
    settledAt: capturedAt,
  });
  if (settled) {
    await emitFeeSettled(tx, fee, 'PAID', input.gatewayTxnId, capturedAt);
    logger.info('fee paid', { applicantId: fee.applicantId, purpose: fee.purpose, orderId: order.id, source: input.source });
    // An objection paid after its question was already upheld (late callback): refund it now.
    if (fee.purpose === 'OBJECTION') await refundIfUpheld(tx, fee.id);
    return 'settled';
  }

  // The fee was already PAID by another order (or WAIVED): this applicant has
  // been charged again. Keep the first payment, refund this one.
  await requestRefund(tx, fee, order.id, input.gatewayTxnId, `fee already ${fee.status}`);
  return 'refund_requested';
}

/**
 * Record that a charge must be refunded. The unique constraint on
 * gateway_txn_id makes this idempotent: detecting the same extra charge twice
 * still yields one refund row. The refund worker sends it to the gateway.
 */
async function requestRefund(tx: Tx, fee: Fee, orderId: string, gatewayTxnId: string, reason: string): Promise<void> {
  if (fee.gatewayTxnId === gatewayTxnId) throw new Error('refusing to refund the payment we kept');
  const { count } = await tx.refund.createMany({
    data: [{ feeId: fee.id, orderId, gatewayTxnId, amountPaise: fee.amountPaise, reason, status: 'REQUESTED', createdAt: now() }],
    skipDuplicates: true,
  });
  if (count === 1) logger.warn('extra charge detected, refund requested', { applicantId: fee.applicantId, orderId, gatewayTxnId, reason });
}

/**
 * Refund an upheld objection's fee (the payment we kept), if its question is
 * UPHELD and the fee is PAID. At most once per fee: the partial unique index
 * refunds_one_upheld_per_fee and the unique gateway_txn_id both make a repeat a
 * no-op, so this is safe from the decision consumer and from a late capture alike.
 */
export async function refundIfUpheld(tx: Tx, feeId: string): Promise<number> {
  return tx.$executeRaw`
    INSERT INTO refunds (id, fee_id, order_id, gateway_txn_id, amount_paise, reason, kind, status, created_at)
    SELECT gen_random_uuid(), f.id, f.paid_order_id, f.gateway_txn_id, f.amount_paise,
           'objection upheld (question ' || d.question || ')', 'OBJECTION_UPHELD', 'REQUESTED', ${now()}
      FROM fees f
      JOIN objection_decisions d ON f.reference = d.key_version_id::text || ':' || d.question
     WHERE f.id = ${feeId}::uuid AND f.purpose = 'OBJECTION' AND f.status = 'PAID' AND d.decision = 'UPHELD'
    ON CONFLICT DO NOTHING`;
}

/**
 * Apply "this order failed" (failure callback, or the gateway's status says so).
 * Only an open order can fail; a CAPTURED order is never un-captured. If no
 * other order is open, the fee becomes FAILED so the applicant can retry.
 */
export async function markOrderFailed(tx: Tx, orderId: string): Promise<boolean> {
  const found = await tx.gatewayOrder.findUnique({ where: { id: orderId } });
  if (!found) return false;
  const fee = await lockFee(tx, found.feeId);
  const { count } = await tx.gatewayOrder.updateMany({
    where: { id: orderId, status: { in: ['CREATING', 'CREATED'] } },
    data: { status: 'FAILED', failedAt: now() },
  });
  if (count === 0) return false;
  const stillOpen = await tx.gatewayOrder.count({ where: { feeId: fee.id, status: { in: ['CREATING', 'CREATED'] } } });
  if (stillOpen === 0) await transitionFee(tx, fee.id, 'FAILED');
  return true;
}
