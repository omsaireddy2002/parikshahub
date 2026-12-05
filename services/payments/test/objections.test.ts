import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEvent, handleEventOnce } from '@pariksha/shared';
import type { GatewayClient } from '../src/gateway';
import { checkInvariants } from '../src/invariants';
import { onObjectionDecided, onObjectionFiled } from '../src/objections';
import { processRefunds } from '../src/reconcile';
import { api, createScratchTable, prisma, resetTables, sendCallback, startPaymentsWithGateway, waitFor, type Env } from './helpers';

/**
 * Scenario 9, the money side: ₹100 per question objected to, refunded exactly
 * once if the question is upheld, never if rejected. Real payments app and real
 * gateway simulator over HTTP (callbacks included), Postgres test_db.
 */
describe('answer key objections (payments)', () => {
  let env: Env;
  const KEY = randomUUID();
  const ref = (q: number) => `${KEY}:${q}`;

  beforeAll(async () => {
    await createScratchTable();
    env = await startPaymentsWithGateway();
  });
  beforeEach(async () => {
    await resetTables();
    await api('POST', `${env.gatewayUrl}/admin/reset`);
  });
  afterAll(async () => {
    await env.close();
    await prisma.$disconnect();
  });

  const faults = (f: object) => api('POST', `${env.gatewayUrl}/admin/faults`, f);
  const capture = (gatewayOrderId: string) => api('POST', `${env.gatewayUrl}/orders/${gatewayOrderId}/capture`);
  const ledger = async (customerRef: string) => (await api('GET', `${env.gatewayUrl}/admin/ledger?customerRef=${encodeURIComponent(customerRef)}`)).body.customers[0];
  const objectionFees = async (id: string) => (await api('GET', `${env.paymentsUrl}/fees/${id}/objections`)).body as { reference: string; status: string; refunds: { kind: string; status: string }[] }[];

  async function file(applicantId: string, questions: number[]) {
    const event = createEvent({ type: 'ObjectionFiled', version: 1, producer: 'scoring', payload: { applicantId, keyVersionId: KEY, shift: 1, questions, filedAt: new Date().toISOString() } });
    await handleEventOnce(prisma, 'payments:ObjectionFiled', event, (tx) => onObjectionFiled(event, tx, env.config));
    return event;
  }
  async function decide(question: number, decision: 'UPHELD' | 'REJECTED') {
    const event = createEvent({ type: 'ObjectionDecided', version: 1, producer: 'scoring', payload: { keyVersionId: KEY, shift: 1, question, decision, decidedAt: new Date().toISOString() } });
    await handleEventOnce(prisma, 'payments:ObjectionDecided', event, (tx) => onObjectionDecided(event, tx));
    return event;
  }
  async function payObjection(applicantId: string, q: number) {
    const r = await api('POST', `${env.paymentsUrl}/fees/${applicantId}/pay`, { purpose: 'OBJECTION', reference: ref(q) });
    expect(r.body.status).toBe('AWAITING_PAYMENT');
    await capture(r.body.gatewayOrderId);
    return r.body as { merchantOrderId: string; gatewayOrderId: string };
  }
  const paid = (id: string, n: number) => waitFor('objection fees paid', async () => (await objectionFees(id)).filter((f) => f.status === 'PAID').length === n, 10_000);
  const failedInvariants = async () => (await checkInvariants(prisma)).filter((c) => !c.passed && c.name !== 'no refunds waiting to be sent');

  it('one fee per candidate + key version + question, even when the event is delivered twice', async () => {
    const id = randomUUID();
    const e = await file(id, [3, 7]);
    await handleEventOnce(prisma, 'payments:ObjectionFiled', e, (tx) => onObjectionFiled(e, tx, env.config)); // redelivered
    await file(id, [7, 9]); // 7 again, from a second filing
    const fees = await objectionFees(id);
    expect(fees.map((f) => f.reference).sort()).toEqual([ref(3), ref(7), ref(9)].sort());
    expect((await prisma.fee.findMany({ where: { applicantId: id, purpose: 'OBJECTION' } })).every((f) => f.amountPaise === 10_000)).toBe(true);
  });

  it('upheld: every paid objection refunded exactly once, despite duplicate callbacks, repeated decisions and two refund passes', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await file(a, [5, 6]);
    await file(b, [5]);
    await faults({ callbackCount: 2 }); // the gateway sends every success callback twice
    await payObjection(a, 5);
    await payObjection(a, 6);
    await payObjection(b, 5);
    await paid(a, 2);
    await paid(b, 1);
    await faults({});

    const e = await decide(5, 'UPHELD');
    await handleEventOnce(prisma, 'payments:ObjectionDecided', e, (tx) => onObjectionDecided(e, tx)); // redelivered: ignored
    await prisma.$transaction((tx) => onObjectionDecided(e, tx)); // even applied again by hand: still one refund
    await decide(6, 'REJECTED');
    await processRefunds(prisma, env.gateway);
    await processRefunds(prisma, env.gateway);

    const feesA = await objectionFees(a);
    expect(feesA.find((f) => f.reference === ref(5))!.refunds).toEqual([expect.objectContaining({ kind: 'OBJECTION_UPHELD', status: 'REFUNDED' })]);
    expect(feesA.find((f) => f.reference === ref(6))!.refunds).toEqual([]); // rejected: kept
    expect((await objectionFees(b))[0].refunds).toHaveLength(1);
    // The gateway's own ledger: one capture and one refund for each upheld objection, one capture for the rejected one.
    expect(await ledger(`${a}/${ref(5)}`)).toMatchObject({ captures: [expect.anything()], refunds: [expect.anything()] });
    expect((await ledger(`${a}/${ref(6)}`)).refunds).toEqual([]);
    expect(await failedInvariants()).toEqual([]);
    // Scoring is told through ObjectionPaid, never FeeSettled (which means "exam fee paid").
    expect(await prisma.outboxEvent.count({ where: { type: 'ObjectionPaid' } })).toBe(3);
    expect(await prisma.outboxEvent.count({ where: { type: 'FeeSettled' } })).toBe(0);
  });

  it('a payment whose callback arrives after the question was upheld is refunded when it settles', async () => {
    const id = randomUUID();
    await file(id, [11]);
    await faults({ delayOneCallback: true });
    const order = await payObjection(id, 11);
    await decide(11, 'UPHELD'); // decided while the payment is still in flight
    await faults({});
    await api('POST', `${env.gatewayUrl}/admin/release-delayed`);
    await paid(id, 1);
    await processRefunds(prisma, env.gateway);
    const [fee] = await objectionFees(id);
    expect(fee.refunds).toEqual([expect.objectContaining({ kind: 'OBJECTION_UPHELD', status: 'REFUNDED' })]);
    // A copy of the same callback, an hour later, changes nothing.
    const cap = (await ledger(`${id}/${ref(11)}`)).captures[0];
    const late = await sendCallback(env.paymentsUrl, { event: 'payment.captured', merchantOrderId: order.merchantOrderId, gatewayTxnId: cap.gatewayTxnId, amountPaise: 10_000 });
    expect(late.body.outcome).toBe('duplicate');
    expect(await prisma.refund.count()).toBe(1);
    expect(await failedInvariants()).toEqual([]);
  });

  it('a refund worker that dies after the gateway refunded (before saving) does not refund twice on retry', async () => {
    const id = randomUUID();
    await file(id, [20]);
    await payObjection(id, 20);
    await paid(id, 1);
    await decide(20, 'UPHELD');
    // The gateway call succeeds, then the "process dies" before the REFUNDED status is committed.
    const dying: GatewayClient = Object.assign(Object.create(Object.getPrototypeOf(env.gateway)), env.gateway, {
      refund: async (input: Parameters<GatewayClient['refund']>[0]) => {
        await env.gateway.refund(input);
        throw new Error('killed mid-refund');
      },
    });
    await processRefunds(prisma, dying); // attempt recorded as failed; the refund row stays REQUESTED
    await processRefunds(prisma, env.gateway); // retry with the same idempotency key
    const l = await ledger(`${id}/${ref(20)}`);
    expect(l.refunds).toHaveLength(1);
    expect((await objectionFees(id))[0].refunds).toEqual([expect.objectContaining({ status: 'REFUNDED' })]);
    expect(await failedInvariants()).toEqual([]);
  });

  it('the invariant check notices an upheld objection that was not refunded, and a refund without an upheld decision', async () => {
    const id = randomUUID();
    await file(id, [30, 31]);
    await payObjection(id, 30);
    await payObjection(id, 31);
    await paid(id, 2);
    // Upheld recorded, but the refund never created (simulated bug).
    await prisma.objectionDecision.create({ data: { keyVersionId: KEY, question: 30, decision: 'UPHELD', decidedAt: new Date() } });
    // A refund created for a question nobody upheld (simulated bug).
    const f31 = await prisma.fee.findFirstOrThrow({ where: { reference: ref(31) } });
    await prisma.refund.create({ data: { feeId: f31.id, orderId: f31.paidOrderId!, gatewayTxnId: f31.gatewayTxnId!, amountPaise: 10_000, reason: 'bug', kind: 'OBJECTION_UPHELD', status: 'REQUESTED', createdAt: new Date() } });
    const names = (await failedInvariants()).map((c) => c.name);
    expect(names).toContain('every paid objection on an upheld question has exactly one refund');
    expect(names).toContain('no objection refunded unless its question was upheld');
    await prisma.refund.deleteMany(); // leave invariant 1 clean
    await prisma.objectionDecision.deleteMany();
  });
});
