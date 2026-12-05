import { randomUUID } from 'node:crypto';
import { logger, now } from '@pariksha/shared';
import { EXAM_FEE, type PaymentsConfig } from './config';
import type { Db } from './db';
import { applyCapture, lockFee, markOrderFailed, transitionFee } from './fee-state';
import type { GatewayClient } from './gateway';

export type PayResult =
  | { kind: 'not_found' }
  | { kind: 'settled'; status: 'PAID' | 'WAIVED' }
  | { kind: 'awaiting_payment'; merchantOrderId: string; gatewayOrderId: string; reused: boolean }
  // The create call timed out. The order may exist at the gateway; the next
  // attempt will ask the gateway before doing anything else.
  | { kind: 'gateway_timeout'; merchantOrderId: string }
  // We could not learn what happened to an earlier order, so we refuse to
  // create another one (that is how applicants get charged twice).
  | { kind: 'gateway_unavailable' };

/**
 * "Pay my exam fee". Never creates a second gateway order while an earlier one
 * might still be paid:
 *
 *  1. Lock the applicant's fee row. Two clicks of "Pay" run one after the other.
 *  2. Already PAID or WAIVED -> nothing to do.
 *  3. For each open order (CREATING or CREATED), ask the gateway first:
 *       CAPTURED  -> apply the capture, done (the callback was just late)
 *       CREATED   -> reuse it: the applicant pays that order
 *       FAILED / NOT_FOUND -> mark it failed and continue
 *       no answer -> stop, return gateway_unavailable
 *  4. Only then create a new order. We store it as CREATING BEFORE calling the
 *     gateway, so if the call times out we still have its id to ask about.
 *
 * The gateway calls happen while the fee row is locked. That is deliberate:
 * it serialises pay attempts per applicant, and the lock covers only one row.
 */
export async function pay(db: Db, gateway: GatewayClient, config: PaymentsConfig, applicantId: string, what: { purpose: string; reference: string } = { purpose: EXAM_FEE, reference: '' }): Promise<PayResult> {
  const fee = await db.fee.findUnique({ where: { applicantId_purpose_reference: { applicantId, purpose: what.purpose, reference: what.reference } } });
  if (!fee) return { kind: 'not_found' };

  return db.$transaction(
    async (tx): Promise<PayResult> => {
      const locked = await lockFee(tx, fee.id);
      if (locked.status === 'PAID' || locked.status === 'WAIVED') return { kind: 'settled', status: locked.status };

      const open = await tx.gatewayOrder.findMany({
        where: { feeId: fee.id, status: { in: ['CREATING', 'CREATED'] } },
        orderBy: { createdAt: 'asc' },
      });
      for (const order of open) {
        let st;
        try {
          st = await gateway.getStatus(order.id);
        } catch (err) {
          logger.warn('gateway status unknown; not creating another order', { orderId: order.id, err });
          return { kind: 'gateway_unavailable' };
        }
        if (st.status === 'CAPTURED' && st.gatewayTxnId && st.amountPaise !== undefined) {
          const outcome = await applyCapture(tx, {
            merchantOrderId: order.id,
            gatewayTxnId: st.gatewayTxnId,
            amountPaise: st.amountPaise,
            source: 'status_query',
          });
          if (outcome === 'settled' || outcome === 'duplicate') return { kind: 'settled', status: 'PAID' };
          return { kind: 'gateway_unavailable' }; // amount mismatch etc.: a human must look
        }
        if (st.status === 'CREATED' && st.gatewayOrderId) {
          if (order.status === 'CREATING') {
            // The create call timed out but the gateway did create it: adopt it.
            await tx.gatewayOrder.update({ where: { id: order.id }, data: { status: 'CREATED', gatewayOrderId: st.gatewayOrderId } });
          }
          return { kind: 'awaiting_payment', merchantOrderId: order.id, gatewayOrderId: st.gatewayOrderId, reused: true };
        }
        await markOrderFailed(tx, order.id); // FAILED or NOT_FOUND at the gateway
      }

      // No order is open. A FAILED fee goes back to PENDING for this new attempt.
      await transitionFee(tx, fee.id, 'PENDING');

      const order = await tx.gatewayOrder.create({
        data: { id: randomUUID(), feeId: fee.id, amountPaise: fee.amountPaise, status: 'CREATING', createdAt: now() },
      });
      try {
        const created = await gateway.createOrder({
          merchantOrderId: order.id,
          amountPaise: order.amountPaise,
          // One customer reference per payable item, so the gateway's ledger groups each fee on its own
          // (an applicant may pay the exam fee and several objections).
          customerRef: fee.reference ? `${applicantId}/${fee.reference}` : applicantId,
          callbackUrl: config.callbackUrl,
        });
        await tx.gatewayOrder.update({ where: { id: order.id }, data: { status: 'CREATED', gatewayOrderId: created.gatewayOrderId } });
        return { kind: 'awaiting_payment', merchantOrderId: order.id, gatewayOrderId: created.gatewayOrderId, reused: false };
      } catch (err) {
        // Outcome unknown. Commit the CREATING row so the next attempt (or
        // reconciliation) can ask the gateway about this exact order.
        logger.warn('gateway create order failed or timed out', { orderId: order.id, err });
        return { kind: 'gateway_timeout', merchantOrderId: order.id };
      }
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}
