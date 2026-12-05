import { logger, now } from '@pariksha/shared';
import type { Db } from './db';
import { applyCapture, markOrderFailed } from './fee-state';
import type { GatewayClient } from './gateway';

/**
 * Reconciliation: callbacks get lost, and the callback and the status query do
 * not always agree. Orders still open after `olderThanMs` (on the controllable
 * clock) are checked with the gateway's status query and settled through the
 * same idempotent functions the callback uses.
 *
 * When the two sources disagree, a capture always wins: a signed callback or a
 * status that says CAPTURED with a transaction id means money moved, so we
 * either keep it (fee unpaid) or refund it (fee already paid). A "FAILED"
 * status only closes an order that is still open; it never undoes a capture.
 *
 * Safe to run in many copies at once: every change is a conditional update
 * under the fee row lock.
 */
export async function reconcileStaleOrders(db: Db, gateway: GatewayClient, olderThanMs: number, limit = 200) {
  const cutoff = new Date(now().getTime() - olderThanMs);
  const stale = await db.gatewayOrder.findMany({
    where: { status: { in: ['CREATING', 'CREATED'] }, createdAt: { lt: cutoff } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });

  const summary = { checked: stale.length, settled: 0, refundRequested: 0, failed: 0, stillOpen: 0, errors: 0 };
  for (const order of stale) {
    let st;
    try {
      st = await gateway.getStatus(order.id);
    } catch (err) {
      summary.errors++;
      logger.warn('reconcile: gateway status failed; will retry next pass', { orderId: order.id, err });
      continue;
    }
    await db.$transaction(async (tx) => {
      if (st.status === 'CAPTURED' && st.gatewayTxnId && st.amountPaise !== undefined) {
        const outcome = await applyCapture(tx, {
          merchantOrderId: order.id,
          gatewayTxnId: st.gatewayTxnId,
          amountPaise: st.amountPaise,
          source: 'status_query',
        });
        if (outcome === 'settled') summary.settled++;
        if (outcome === 'refund_requested') summary.refundRequested++;
      } else if (st.status === 'FAILED' || (st.status === 'NOT_FOUND' && order.status === 'CREATING')) {
        // NOT_FOUND for a CREATING order: our create call never reached the gateway.
        if (await markOrderFailed(tx, order.id)) summary.failed++;
      } else if (st.status === 'CREATED' && st.gatewayOrderId && order.status === 'CREATING') {
        await tx.gatewayOrder.updateMany({
          where: { id: order.id, status: 'CREATING' },
          data: { status: 'CREATED', gatewayOrderId: st.gatewayOrderId },
        });
        summary.stillOpen++;
      } else {
        summary.stillOpen++;
      }
    });
  }
  if (summary.checked > 0) logger.info('reconciliation pass', summary);
  return summary;
}

/**
 * Send requested refunds to the gateway.
 *
 * Exactly once, even with crashes and many workers:
 *  - FOR UPDATE SKIP LOCKED: two workers never send the same refund at once;
 *  - the refund row's id is the gateway idempotency key: if we crash after the
 *    gateway refunded but before we saved REFUNDED, the retry returns the same
 *    refund instead of making a new one.
 */
export async function processRefunds(db: Db, gateway: GatewayClient, limit = 20) {
  return db.$transaction(
    async (tx) => {
      const due = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM refunds
         WHERE status = 'REQUESTED'
         ORDER BY created_at
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`;
      const summary = { refunded: 0, failed: 0 };
      for (const { id } of due) {
        const refund = await tx.refund.findUniqueOrThrow({ where: { id } });
        try {
          const res = await gateway.refund({ gatewayTxnId: refund.gatewayTxnId, amountPaise: refund.amountPaise, idempotencyKey: refund.id });
          await tx.refund.update({ where: { id }, data: { status: 'REFUNDED', gatewayRefundId: res.refundId, refundedAt: now() } });
          summary.refunded++;
          logger.info('refund completed', { refundId: id, gatewayTxnId: refund.gatewayTxnId });
        } catch (err) {
          summary.failed++;
          const attempts = refund.attempts + 1;
          await tx.refund.update({ where: { id }, data: { attempts, lastError: (err as Error).message } });
          (attempts >= 5 ? logger.error : logger.warn)('refund attempt failed; will retry', { refundId: id, attempts, err });
        }
      }
      return summary;
    },
    { timeout: 60_000 },
  );
}
