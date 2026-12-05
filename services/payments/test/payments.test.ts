import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setLocalClockOffset } from '@pariksha/shared';
import { checkInvariants } from '../src/invariants';
import { processRefunds, reconcileStaleOrders } from '../src/reconcile';
import {
  api,
  createScratchTable,
  feeSettledEvents,
  prisma,
  resetTables,
  sendCallback,
  startPaymentsWithGateway,
  submitApplication,
  waitFor,
  type Env,
} from './helpers';

/**
 * Invariant 1 and Scenario 1: an applicant is charged the exam fee at most
 * once; a charge we do not keep is refunded exactly once.
 */
describe('exam fee payments', () => {
  let env: Env;

  beforeAll(async () => {
    await createScratchTable();
    env = await startPaymentsWithGateway();
  });
  beforeEach(async () => {
    await resetTables();
    await api('POST', `${env.gatewayUrl}/admin/reset`);
    setLocalClockOffset(0);
  });
  afterEach(async () => {
    // Every test must leave invariant 1 intact.
    await processRefunds(prisma, env.gateway);
    const checks = await checkInvariants(prisma);
    expect(checks.filter((c) => !c.passed)).toEqual([]);
  });
  afterAll(async () => {
    setLocalClockOffset(0);
    await env.close();
    await prisma.$disconnect();
  });

  const faults = (f: object) => api('POST', `${env.gatewayUrl}/admin/faults`, f);
  const pay = (id: string) => api('POST', `${env.paymentsUrl}/fees/${id}/pay`);
  const fee = async (id: string) => (await api('GET', `${env.paymentsUrl}/fees/${id}`)).body;
  const capture = (gatewayOrderId: string) => api('POST', `${env.gatewayUrl}/orders/${gatewayOrderId}/capture`);
  const ledger = async (id: string) => (await api('GET', `${env.gatewayUrl}/admin/ledger?customerRef=${id}`)).body.customers[0];

  /** A non-waived applicant with an open, paid-for-nothing-yet order. */
  async function applicantWithOrder() {
    const id = randomUUID();
    await submitApplication(env.config, id);
    const r = await pay(id);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('AWAITING_PAYMENT');
    return { id, order: r.body as { merchantOrderId: string; gatewayOrderId: string } };
  }

  it('applies a duplicate success callback once', async () => {
    const { id, order } = await applicantWithOrder();
    await faults({ callbackCount: 2 });
    await capture(order.gatewayOrderId);

    const f = await waitFor('two callbacks processed', async () => {
      const v = await fee(id);
      return v.orders[0].callbacksProcessed === 2 && v;
    });
    expect(f.status).toBe('PAID');
    expect(f.refunds).toEqual([]);
    expect(await feeSettledEvents(id)).toHaveLength(1);
    const outcomes = await prisma.gatewayCallback.findMany({ where: { merchantOrderId: order.merchantOrderId }, orderBy: { id: 'asc' } });
    // The two copies may race; exactly one settles, the other is a duplicate.
    expect(outcomes.map((c) => c.outcome).sort()).toEqual(['duplicate', 'settled']);
  });

  it('ignores a success callback that arrives an hour late', async () => {
    const { id, order } = await applicantWithOrder();
    await faults({ callbackCount: 2, delayOneCallback: true });
    await capture(order.gatewayOrderId);
    await waitFor('fee paid', async () => (await fee(id)).status === 'PAID');

    setLocalClockOffset(60 * 60_000); // an hour later
    expect((await api('POST', `${env.gatewayUrl}/admin/release-delayed`)).body.released).toBe(1);

    const f = await waitFor('late callback recorded', async () => {
      const v = await fee(id);
      return v.orders[0].callbacksProcessed === 2 && v;
    });
    expect(f.status).toBe('PAID');
    expect(f.refunds).toEqual([]);
    expect(await feeSettledEvents(id)).toHaveLength(1);
  });

  it('rejects a callback with a bad signature, but keeps it for audit', async () => {
    const { id, order } = await applicantWithOrder();
    const forged = { event: 'payment.captured', merchantOrderId: order.merchantOrderId, gatewayTxnId: 'txn_forged', amountPaise: 50_000 };

    const r = await sendCallback(env.paymentsUrl, forged, 'wrong-secret');
    expect(r.status).toBe(401);
    expect((await fee(id)).status).toBe('PENDING');
    const stored = await prisma.gatewayCallback.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0].signatureValid).toBe(false);
    expect(stored[0].rawBody).toContain('txn_forged');
  });

  it('applies many identical callbacks arriving at the same moment exactly once', async () => {
    const { id, order } = await applicantWithOrder();
    await faults({ callbackCount: 0 }); // we send the callbacks ourselves
    const captured = await capture(order.gatewayOrderId);
    const body = {
      event: 'payment.captured',
      merchantOrderId: order.merchantOrderId,
      gatewayTxnId: captured.body.gatewayTxnId,
      amountPaise: 50_000,
    };

    const results = await Promise.all(Array.from({ length: 20 }, () => sendCallback(env.paymentsUrl, body)));

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.outcome === 'settled')).toHaveLength(1);
    expect(results.filter((r) => r.body.outcome === 'duplicate')).toHaveLength(19);
    expect((await fee(id)).status).toBe('PAID');
    expect(await feeSettledEvents(id)).toHaveLength(1);
  });

  it('lets only one of many simultaneous "Pay" clicks create a gateway order', async () => {
    const id = randomUUID();
    await submitApplication(env.config, id);
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(id)));
    const orderIds = new Set(results.map((r) => r.body.merchantOrderId));
    expect(orderIds.size).toBe(1);
    expect(await prisma.gatewayOrder.count()).toBe(1);
  });

  it('after a create timeout, a retry asks the gateway and reuses the same order', async () => {
    const id = randomUUID();
    await submitApplication(env.config, id);
    await faults({ createDelayMs: 1500 }); // client gives up after 500ms; gateway still creates it

    const first = await pay(id);
    expect(first.status).toBe(504);
    await faults({});

    const second = await pay(id);
    expect(second.body.status).toBe('AWAITING_PAYMENT');
    expect(second.body.reused).toBe(true);
    expect(second.body.merchantOrderId).toBe(first.body.merchantOrderId);
    expect(await prisma.gatewayOrder.count()).toBe(1);
  });

  it('settles a payment whose callback was lost, through reconciliation', async () => {
    const { id, order } = await applicantWithOrder();
    await faults({ callbackCount: 0 });
    await capture(order.gatewayOrderId);
    expect((await fee(id)).status).toBe('PENDING');

    // Not yet stale: reconciliation leaves it alone.
    expect((await reconcileStaleOrders(prisma, env.gateway, env.config.reconcileAfterMs)).checked).toBe(0);

    setLocalClockOffset(16 * 60_000);
    const summary = await reconcileStaleOrders(prisma, env.gateway, env.config.reconcileAfterMs);
    expect(summary.settled).toBe(1);
    expect((await fee(id)).status).toBe('PAID');
    expect(await feeSettledEvents(id)).toHaveLength(1);
  });

  it('when status says FAILED but a signed capture arrives later, the capture wins', async () => {
    const { id, order } = await applicantWithOrder();
    await faults({ delayOneCallback: true, statusDisagree: 'FAILED' });
    await capture(order.gatewayOrderId);

    setLocalClockOffset(16 * 60_000);
    expect((await reconcileStaleOrders(prisma, env.gateway, env.config.reconcileAfterMs)).failed).toBe(1);
    expect((await fee(id)).status).toBe('FAILED');

    await api('POST', `${env.gatewayUrl}/admin/release-delayed`);
    const f = await waitFor('capture applied', async () => {
      const v = await fee(id);
      return v.status === 'PAID' && v;
    });
    expect(f.orders[0].status).toBe('CAPTURED');
    expect(f.refunds).toEqual([]);
  });

  it('retry after a misleading status leads to two captures and exactly one refund', async () => {
    const { id, order: first } = await applicantWithOrder();
    // Applicant pays order 1; its callback is delayed and the status query wrongly says FAILED.
    await faults({ delayOneCallback: true, statusDisagree: 'FAILED' });
    await capture(first.gatewayOrderId);

    // Applicant retries: we ask about order 1, are told FAILED, and open order 2.
    const retry = await pay(id);
    expect(retry.body.status).toBe('AWAITING_PAYMENT');
    expect(retry.body.reused).toBe(false);
    expect(retry.body.gatewayOrderId).not.toBe(first.gatewayOrderId);

    await faults({});
    await capture(retry.body.gatewayOrderId);
    await waitFor('paid by order 2', async () => (await fee(id)).paidOrderId === retry.body.merchantOrderId);

    // Order 1's capture finally arrives: the applicant has been charged twice.
    await api('POST', `${env.gatewayUrl}/admin/release-delayed`);
    await waitFor('refund requested', async () => (await fee(id)).refunds.length === 1);

    // Two refund passes (e.g. two workers, or a retry) still refund once.
    await processRefunds(prisma, env.gateway);
    await processRefunds(prisma, env.gateway);

    const f = await fee(id);
    expect(f.status).toBe('PAID');
    expect(f.paidOrderId).toBe(retry.body.merchantOrderId);
    expect(f.refunds).toHaveLength(1);
    expect(f.refunds[0].merchantOrderId).toBe(first.merchantOrderId);
    expect(f.refunds[0].status).toBe('REFUNDED');

    const money = await ledger(id);
    expect(money.captures).toHaveLength(2);
    expect(money.refunds).toHaveLength(1);
    expect(money.refunds[0].gatewayTxnId).toBe(f.refunds[0].gatewayTxnId);
    expect(await feeSettledEvents(id)).toHaveLength(1);
  });

  it('waived applicants are settled without the gateway, once', async () => {
    const id = randomUUID();
    const event = await submitApplication(env.config, id, true);
    // The same event delivered again changes nothing.
    await submitApplication(env.config, id, true);

    const f = await fee(id);
    expect(f.status).toBe('WAIVED');
    expect(f.orders).toEqual([]);
    const settled = await feeSettledEvents(id);
    expect(settled).toHaveLength(1);
    expect(settled[0].envelope.payload).toMatchObject({ status: 'WAIVED', amountPaise: 0 });
    expect(event.payload.feeWaiver).toBe(true);

    expect((await pay(id)).body).toEqual({ status: 'WAIVED' });
    expect(await prisma.gatewayOrder.count()).toBe(0);
  });

  it('a duplicate ApplicationSubmitted never creates a second fee', async () => {
    const id = randomUUID();
    await submitApplication(env.config, id);
    await submitApplication(env.config, id); // different eventId, same applicant
    expect(await prisma.fee.count({ where: { applicantId: id } })).toBe(1);
  });
});
