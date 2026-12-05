import type { Db } from './db';

export interface InvariantCheck {
  name: string;
  passed: boolean;
  violations: unknown[];
}

/**
 * Invariant 1, checked against this service's own records. Used by the
 * scenario runner through GET /internal/invariants.
 *
 * "Charged at most once" counts captured orders per fee, minus refunds.
 * A refund that is REQUESTED but not yet sent is counted as handled here
 * (the extra charge is known and being returned); the separate
 * refunds-pending check lets a caller wait until they have all gone out.
 */
export async function checkInvariants(db: Db): Promise<InvariantCheck[]> {
  const overCharged = await db.$queryRaw<unknown[]>`
    SELECT f.applicant_id::text, f.status::text,
           c.captured, coalesce(r.refunds, 0)::int AS refunds
      FROM fees f
      JOIN (SELECT fee_id, count(*)::int AS captured FROM gateway_orders WHERE status = 'CAPTURED' GROUP BY fee_id) c
        ON c.fee_id = f.id
      LEFT JOIN (SELECT fee_id, count(*)::int AS refunds FROM refunds GROUP BY fee_id) r
        ON r.fee_id = f.id
     WHERE c.captured - coalesce(r.refunds, 0) > (CASE WHEN f.status = 'WAIVED' THEN 0 ELSE 1 END)`;

  const refundedTwice = await db.$queryRaw<unknown[]>`
    SELECT gateway_txn_id, count(*)::int AS refunds FROM refunds GROUP BY gateway_txn_id HAVING count(*) > 1`;

  // The kept payment is refunded only for an objection whose question was upheld.
  const keptChargeRefunded = await db.$queryRaw<unknown[]>`
    SELECT f.applicant_id::text, f.purpose, f.reference, r.gateway_txn_id, r.kind
      FROM refunds r JOIN fees f ON f.id = r.fee_id
      LEFT JOIN objection_decisions d ON f.reference = d.key_version_id::text || ':' || d.question
     WHERE f.gateway_txn_id = r.gateway_txn_id
       AND NOT (r.kind = 'OBJECTION_UPHELD' AND f.purpose = 'OBJECTION' AND d.decision = 'UPHELD')`;

  // Scenario 9: every paid objection on an upheld question has exactly one upheld refund...
  const upheldNotRefunded = await db.$queryRaw<unknown[]>`
    SELECT f.applicant_id::text, f.reference, count(r.id)::int AS upheld_refunds
      FROM fees f
      JOIN objection_decisions d ON f.reference = d.key_version_id::text || ':' || d.question AND d.decision = 'UPHELD'
      LEFT JOIN refunds r ON r.fee_id = f.id AND r.kind = 'OBJECTION_UPHELD'
     WHERE f.purpose = 'OBJECTION' AND f.status = 'PAID'
     GROUP BY f.applicant_id, f.reference HAVING count(r.id) <> 1 LIMIT 20`;
  // ...and no objection is refunded unless its question was upheld.
  const refundedNotUpheld = await db.$queryRaw<unknown[]>`
    SELECT f.applicant_id::text, f.reference, d.decision
      FROM refunds r JOIN fees f ON f.id = r.fee_id
      LEFT JOIN objection_decisions d ON f.reference = d.key_version_id::text || ':' || d.question
     WHERE r.kind = 'OBJECTION_UPHELD' AND d.decision IS DISTINCT FROM 'UPHELD' LIMIT 20`;

  const paidWithoutCapture = await db.$queryRaw<unknown[]>`
    SELECT f.applicant_id::text
      FROM fees f LEFT JOIN gateway_orders o ON o.id = f.paid_order_id
     WHERE f.status = 'PAID'
       AND (o.id IS NULL OR o.status <> 'CAPTURED' OR o.gateway_txn_id IS DISTINCT FROM f.gateway_txn_id)`;

  const refundsPending = await db.$queryRaw<unknown[]>`
    SELECT id::text, gateway_txn_id, attempts FROM refunds WHERE status = 'REQUESTED'`;

  const check = (name: string, violations: unknown[]): InvariantCheck => ({ name, passed: violations.length === 0, violations });
  return [
    check('each fee charged at most once (captures minus refunds)', overCharged),
    check('each charge refunded at most once', refundedTwice),
    check('the kept payment is never refunded (except an upheld objection)', keptChargeRefunded),
    check('every paid objection on an upheld question has exactly one refund', upheldNotRefunded),
    check('no objection refunded unless its question was upheld', refundedNotUpheld),
    check('every PAID fee points at its captured order', paidWithoutCapture),
    check('no refunds waiting to be sent', refundsPending),
  ];
}
