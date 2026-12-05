import { now, type EventEnvelope, type ObjectionDecidedV1, type ObjectionFiledV1 } from '@pariksha/shared';
import { OBJECTION, objectionRef, type PaymentsConfig } from './config';
import type { Db, Tx } from './db';

/**
 * Answer key objections, the money side (Scenario 9). Scoring owns objections
 * and decisions; payments owns the ₹100 per question and its refund.
 *
 *  ObjectionFiled    -> one OBJECTION fee for (applicant, key version, question):
 *                       the unique (applicant, purpose, reference) key means a
 *                       redelivered event cannot create a second one. The
 *                       candidate then pays it like the exam fee (same pay flow,
 *                       same callback idempotency, same reconciliation).
 *  ObjectionDecided  -> recorded; if UPHELD, every PAID fee for that question
 *                       gets one OBJECTION_UPHELD refund (partial unique index:
 *                       at most one per fee). A fee that is paid LATER (late
 *                       callback) is refunded when it settles (fee-state.ts).
 *                       REJECTED: nothing is refunded.
 * The refund worker sends refunds with the refund id as the gateway's
 * idempotency key, so a worker killed mid-refund never refunds twice.
 */

export async function onObjectionFiled(event: EventEnvelope, tx: Tx, config: PaymentsConfig) {
  if (event.version !== 1) throw new Error(`unsupported ObjectionFiled version ${event.version}`);
  const p = event.payload as ObjectionFiledV1;
  await tx.fee.createMany({
    data: p.questions.map((q) => ({
      applicantId: p.applicantId,
      purpose: OBJECTION,
      reference: objectionRef(p.keyVersionId, q),
      amountPaise: config.objectionFeePaise,
      status: 'PENDING' as const,
      createdAt: now(),
    })),
    skipDuplicates: true,
  });
}

export async function onObjectionDecided(event: EventEnvelope, tx: Tx) {
  if (event.version !== 1) throw new Error(`unsupported ObjectionDecided version ${event.version}`);
  const p = event.payload as ObjectionDecidedV1;
  // Decisions are final: the first one recorded stands (scoring refuses to change one).
  await tx.$executeRaw`
    INSERT INTO objection_decisions (key_version_id, question, decision, decided_at)
    VALUES (${p.keyVersionId}::uuid, ${p.question}, ${p.decision}, ${new Date(p.decidedAt)})
    ON CONFLICT DO NOTHING`;
  if (p.decision !== 'UPHELD') return;
  await tx.$executeRaw`
    INSERT INTO refunds (id, fee_id, order_id, gateway_txn_id, amount_paise, reason, kind, status, created_at)
    SELECT gen_random_uuid(), f.id, f.paid_order_id, f.gateway_txn_id, f.amount_paise,
           ${`objection upheld (question ${p.question})`}, 'OBJECTION_UPHELD', 'REQUESTED', ${now()}
      FROM fees f
     WHERE f.purpose = 'OBJECTION' AND f.reference = ${objectionRef(p.keyVersionId, p.question)} AND f.status = 'PAID'
    ON CONFLICT DO NOTHING`;
}

/** Money per objection question: paid, refunded, decision. For Finance and the scenario runner. */
export async function objectionMoney(db: Db) {
  return db.$queryRaw<{ reference: string; decision: string | null; fees: number; paid: number; upheld_refunds: number; refunded: number; refunds_pending: number }[]>`
    SELECT f.reference, d.decision,
           count(*)::int AS fees,
           count(*) FILTER (WHERE f.status = 'PAID')::int AS paid,
           count(r.id)::int AS upheld_refunds,
           count(r.id) FILTER (WHERE r.status = 'REFUNDED')::int AS refunded,
           count(r.id) FILTER (WHERE r.status = 'REQUESTED')::int AS refunds_pending
      FROM fees f
      LEFT JOIN objection_decisions d ON f.reference = d.key_version_id::text || ':' || d.question
      LEFT JOIN refunds r ON r.fee_id = f.id AND r.kind = 'OBJECTION_UPHELD'
     WHERE f.purpose = 'OBJECTION'
     GROUP BY f.reference, d.decision
     ORDER BY f.reference`;
}
