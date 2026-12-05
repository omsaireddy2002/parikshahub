import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, handleEventOnce, setLocalClockOffset, type ObjectionDecidedV1, type ObjectionFiledV1 } from '@pariksha/shared';
import { publishKey } from '../src/keys';
import { decideQuestion, fileObjections, objectionSummary, onObjectionPaid, revisionDraft } from '../src/objections';
import { keyFor, prisma, resetScoring, seedRoster } from './helpers';

/** Scenario 9, the scoring side: filing within the window, paid marks, final decisions, the revised key draft. */
describe('answer key objections (scoring)', () => {
  beforeEach(async () => {
    await resetScoring();
    setLocalClockOffset(0);
  });
  afterAll(async () => {
    setLocalClockOffset(0);
    await prisma.$disconnect();
  });

  const DAY = 24 * 60 * 60_000;
  async function provisional(shift: number) {
    const r = await publishKey(prisma, { shift, status: 'PROVISIONAL', reason: 'provisional key', answers: keyFor(shift), objectionsCloseAt: new Date(Date.now() + 2 * DAY).toISOString() });
    if (!r.ok) throw new Error(r.error);
    return r.key;
  }
  const outbox = async <T>(type: string) => (await prisma.outboxEvent.findMany({ where: { type }, orderBy: { id: 'asc' } })).map((e) => (e.envelope as { payload: T }).payload);
  const pay = (applicantId: string, keyVersionId: string, question: number) => {
    const e = createEvent({ type: 'ObjectionPaid', version: 1, producer: 'payments', payload: { applicantId, keyVersionId, question, amountPaise: 10_000, gatewayTxnId: 'txn', paidAt: new Date().toISOString() } });
    return handleEventOnce(prisma, 'scoring:ObjectionPaid', e, (tx) => onObjectionPaid(e, tx));
  };

  it('a candidate objects only to their own shift\'s provisional key, once per question, while the window is open', async () => {
    const { entries } = await seedRoster(6);
    const k1 = await provisional(1);
    await provisional(2);
    const me = entries.find((e) => e.shift === 1)!;
    const r = await fileObjections(prisma, me.applicantId, [12, 47, 12]);
    expect(r).toMatchObject({ keyVersionId: k1.id, shift: 1, filed: [12, 47], alreadyFiled: [] });
    expect(r.payments).toEqual([{ purpose: 'OBJECTION', reference: `${k1.id}:12` }, { purpose: 'OBJECTION', reference: `${k1.id}:47` }]);
    const again = await fileObjections(prisma, me.applicantId, [47, 90]);
    expect(again).toMatchObject({ filed: [90], alreadyFiled: [47] });
    expect(await prisma.objection.count()).toBe(3);
    // One ObjectionFiled per filing, listing only the new questions (payments makes one fee each).
    expect((await outbox<ObjectionFiledV1>('ObjectionFiled')).map((p) => p.questions)).toEqual([[12, 47], [90]]);

    await expect(fileObjections(prisma, me.applicantId, [151])).rejects.toThrow(/1\.\.150/);
    setLocalClockOffset(2 * DAY + 60_000); // the window has closed
    await expect(fileObjections(prisma, me.applicantId, [5])).rejects.toThrow(/closed/);
  });

  it('two filings at the same moment still create each objection once', async () => {
    const { entries } = await seedRoster(3);
    await provisional(1);
    const me = entries.find((e) => e.shift === 1)!;
    await Promise.all(Array.from({ length: 5 }, () => fileObjections(prisma, me.applicantId, [1, 2, 3])));
    expect(await prisma.objection.count()).toBe(3);
    const filed = (await outbox<ObjectionFiledV1>('ObjectionFiled')).flatMap((p) => p.questions).sort();
    expect(filed).toEqual([1, 2, 3]);
  });

  it('the expert decides each question once, after the window; the decision applies to every objection on it', async () => {
    const { entries } = await seedRoster(9);
    const k = await provisional(1);
    const shift1 = entries.filter((e) => e.shift === 1);
    for (const e of shift1) await fileObjections(prisma, e.applicantId, [7, 8]);
    await pay(shift1[0].applicantId, k.id, 7);
    await pay(shift1[0].applicantId, k.id, 7); // a duplicate event changes nothing

    await expect(decideQuestion(prisma, k.id, { question: 7, decision: 'UPHELD', reason: 'option C is also correct', accepted: ['B', 'C'] })).rejects.toThrow(/open until/);
    setLocalClockOffset(2 * DAY + 60_000);
    const up = await decideQuestion(prisma, k.id, { question: 7, decision: 'UPHELD', reason: 'option C is also correct', accepted: ['B', 'C'] });
    expect(up).toMatchObject({ decision: 'UPHELD', objections: shift1.length, repeated: false });
    await decideQuestion(prisma, k.id, { question: 8, decision: 'REJECTED', reason: 'the key is correct' });
    expect((await decideQuestion(prisma, k.id, { question: 7, decision: 'UPHELD', reason: 'option C is also correct', accepted: ['B', 'C'] })).repeated).toBe(true);
    await expect(decideQuestion(prisma, k.id, { question: 7, decision: 'REJECTED', reason: 'changed my mind' })).rejects.toThrow(/already upheld/);
    await expect(decideQuestion(prisma, k.id, { question: 9, decision: 'UPHELD', reason: 'no corrected answer given' })).rejects.toThrow(/corrected answer/);

    const summary = await objectionSummary(prisma, k.id);
    expect(summary).toEqual([
      { question: 7, filed: shift1.length, paid: 1, decision: 'UPHELD' },
      { question: 8, filed: shift1.length, paid: 0, decision: 'REJECTED' },
    ]);
    expect((await outbox<ObjectionDecidedV1>('ObjectionDecided')).map((p) => [p.question, p.decision])).toEqual([[7, 'UPHELD'], [8, 'REJECTED']]);

    // The revised key draft applies the upheld change, nothing else.
    const draft = (await revisionDraft(prisma, k.id))!;
    expect(draft.publishWith.answers[6]).toEqual({ q: 7, accepted: ['B', 'C'] });
    expect(draft.publishWith.answers[7]).toEqual(keyFor(1)[7]);
    expect(draft.publishWith.status).toBe('FINAL');
  });
});
