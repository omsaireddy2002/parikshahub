import {
  EVENT_TYPES,
  createEvent,
  now,
  writeOutbox,
  type EventEnvelope,
  type ObjectionDecidedV1,
  type ObjectionFiledV1,
  type ObjectionPaidV1,
} from '@pariksha/shared';
import type { Db, Tx } from './db';
import { keyEntries, latestKey } from './keys';
import { currentRosterRun, rosterShift } from './roster';
import { OPTIONS, QUESTIONS, type KeyEntry } from './rules';

/**
 * Answer key objections (Scenario 9), the scoring side.
 *
 *  file      While the shift's latest key is PROVISIONAL and its objection
 *            window is open (controllable clock), a candidate objects to
 *            questions of THEIR OWN shift's paper (from scoring's roster). One
 *            objection per candidate + key version + question (unique key);
 *            ObjectionFiled goes to payments, which creates the ₹100 fees.
 *  paid      ObjectionPaid (from payments) marks the objection paid.
 *  decide    After the window closes, the subject expert upholds or rejects a
 *            question, once. The decision applies to every objection on that
 *            question and goes to payments (ObjectionDecided), which refunds
 *            every paid objection on an upheld question exactly once.
 *  draft     The provisional key with every upheld change applied: what the
 *            expert publishes as the revised key (POST /keys).
 */

export class ObjectionRefused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export async function fileObjections(db: Db, applicantId: string, questionsIn: unknown) {
  const questions = [...new Set(Array.isArray(questionsIn) ? questionsIn : [])];
  if (questions.length === 0 || questions.length > QUESTIONS || !questions.every((q) => Number.isInteger(q) && q >= 1 && q <= QUESTIONS)) {
    throw new ObjectionRefused(`questions must be a list of question numbers 1..${QUESTIONS}`);
  }
  return db.$transaction(async (tx) => {
    const roster = await currentRosterRun(tx);
    const shift = roster ? await rosterShift(tx, roster.runId, applicantId) : null;
    if (!shift) throw new ObjectionRefused('you are not on the exam roster', 404);
    const key = await latestKey(tx, shift);
    if (!key || key.status !== 'PROVISIONAL') throw new ObjectionRefused('there is no provisional key open for objections for your shift', 409);
    if (!key.objectionsCloseAt || now().getTime() >= key.objectionsCloseAt.getTime()) {
      throw new ObjectionRefused(`objections to this key closed at ${key.objectionsCloseAt?.toISOString() ?? 'publication'}`, 409);
    }
    const at = now();
    const filed = await tx.$queryRaw<{ question: number }[]>`
      INSERT INTO objections (id, applicant_id, key_version_id, shift, question, filed_at)
      SELECT gen_random_uuid(), ${applicantId}::uuid, ${key.id}::uuid, ${shift}, q, ${at}
        FROM unnest(${questions as number[]}::int[]) AS t(q)
      ON CONFLICT (applicant_id, key_version_id, question) DO NOTHING
      RETURNING question`;
    const newQuestions = filed.map((f) => f.question).sort((a, b) => a - b);
    if (newQuestions.length > 0) {
      const payload: ObjectionFiledV1 = { applicantId, keyVersionId: key.id, shift, questions: newQuestions, filedAt: at.toISOString() };
      await writeOutbox(tx, createEvent({ type: EVENT_TYPES.ObjectionFiled, version: 1, producer: 'scoring', payload }));
    }
    return {
      keyVersionId: key.id,
      shift,
      closesAt: key.objectionsCloseAt.toISOString(),
      filed: newQuestions,
      alreadyFiled: (questions as number[]).filter((q) => !newQuestions.includes(q)).sort((a, b) => a - b),
      // How to pay: POST /api/payments/fees/{applicantId}/pay with each of these (₹100 each).
      payments: (questions as number[]).sort((a, b) => a - b).map((q) => ({ purpose: 'OBJECTION', reference: `${key.id}:${q}` })),
    };
  });
}

export async function onObjectionPaid(event: EventEnvelope, tx: Tx) {
  if (event.version !== 1) throw new Error(`unsupported ObjectionPaid version ${event.version}`);
  const p = event.payload as ObjectionPaidV1;
  await tx.objection.updateMany({
    where: { applicantId: p.applicantId, keyVersionId: p.keyVersionId, question: p.question, paidAt: null },
    data: { paidAt: new Date(p.paidAt) },
  });
}

export async function decideQuestion(
  db: Db,
  keyVersionId: string,
  input: { question?: unknown; decision?: unknown; reason?: unknown; accepted?: unknown; dropped?: unknown },
) {
  const question = Number(input.question);
  const decision = input.decision;
  const reason = String(input.reason ?? '').trim();
  if (!Number.isInteger(question) || question < 1 || question > QUESTIONS) throw new ObjectionRefused(`question must be 1..${QUESTIONS}`);
  if (decision !== 'UPHELD' && decision !== 'REJECTED') throw new ObjectionRefused('decision must be UPHELD or REJECTED');
  if (reason.length < 5) throw new ObjectionRefused('a reason (at least 5 characters) is required');
  let change: { accepted: string[] } | { dropped: true } | null = null;
  if (decision === 'UPHELD') {
    if (input.dropped === true) change = { dropped: true };
    else if (Array.isArray(input.accepted) && input.accepted.length > 0 && input.accepted.every((o) => (OPTIONS as readonly string[]).includes(o as string))) {
      change = { accepted: [...new Set(input.accepted as string[])].sort() };
    } else throw new ObjectionRefused('an upheld question needs the corrected answer: { accepted: ["A", ...] } or { dropped: true }');
  }

  return db.$transaction(async (tx) => {
    const key = await tx.answerKeyVersion.findUnique({ where: { id: keyVersionId } });
    if (!key) throw new ObjectionRefused('no such key version', 404);
    if (key.status !== 'PROVISIONAL') throw new ObjectionRefused('only a provisional key takes objections', 409);
    if (!key.objectionsCloseAt || now().getTime() < key.objectionsCloseAt.getTime()) {
      throw new ObjectionRefused(`objections are open until ${key.objectionsCloseAt?.toISOString()}: decide after they close`, 409);
    }
    const at = now();
    const inserted = await tx.$executeRaw`
      INSERT INTO question_decisions (key_version_id, question, decision, reason, change, decided_at)
      VALUES (${keyVersionId}::uuid, ${question}, ${decision}, ${reason}, ${change ? JSON.stringify(change) : null}::jsonb, ${at})
      ON CONFLICT DO NOTHING`;
    const existing = await tx.questionDecision.findUniqueOrThrow({ where: { keyVersionId_question: { keyVersionId, question } } });
    if (inserted === 0) {
      // Decisions are final. The same decision again is a harmless repeat; a different one is refused.
      if (existing.decision !== decision) throw new ObjectionRefused(`question ${question} was already ${existing.decision.toLowerCase()}`, 409);
      return { keyVersionId, question, decision: existing.decision, repeated: true, objections: await tx.objection.count({ where: { keyVersionId, question } }) };
    }
    const affected = await tx.objection.updateMany({ where: { keyVersionId, question }, data: { decision } });
    const payload: ObjectionDecidedV1 = { keyVersionId, shift: key.shift, question, decision, decidedAt: at.toISOString() };
    await writeOutbox(tx, createEvent({ type: EVENT_TYPES.ObjectionDecided, version: 1, producer: 'scoring', payload }));
    return { keyVersionId, question, decision, repeated: false, objections: affected.count };
  });
}

/** Per question: objections filed, paid, decision. For the subject expert. */
export async function objectionSummary(db: Db, keyVersionId: string) {
  const rows = await db.$queryRaw<{ question: number; filed: number; paid: number; decision: string | null }[]>`
    SELECT o.question, count(*)::int AS filed, count(o.paid_at)::int AS paid, d.decision
      FROM objections o LEFT JOIN question_decisions d ON d.key_version_id = o.key_version_id AND d.question = o.question
     WHERE o.key_version_id = ${keyVersionId}::uuid
     GROUP BY o.question, d.decision ORDER BY o.question`;
  return rows;
}

/** The provisional key with every upheld change applied: the draft of the revised key. */
export async function revisionDraft(db: Db, keyVersionId: string) {
  const key = await db.answerKeyVersion.findUnique({ where: { id: keyVersionId } });
  if (!key) return null;
  const decisions = await db.questionDecision.findMany({ where: { keyVersionId, decision: 'UPHELD' }, orderBy: { question: 'asc' } });
  const changes = new Map(decisions.map((d) => [d.question, d.change as { accepted: string[] } | { dropped: true }]));
  const answers: KeyEntry[] = keyEntries(key).map((e) => {
    const c = changes.get(e.q);
    if (!c) return e;
    return 'dropped' in c ? { q: e.q, dropped: true } : { q: e.q, accepted: c.accepted };
  });
  return {
    basedOn: { keyVersionId, shift: key.shift, version: key.version },
    upheld: decisions.map((d) => ({ question: d.question, change: d.change, reason: d.reason })),
    publishWith: { shift: key.shift, status: 'FINAL', reason: `revised after objections: ${decisions.map((d) => `Q${d.question}`).join(', ') || 'no change'}`, answers },
  };
}
