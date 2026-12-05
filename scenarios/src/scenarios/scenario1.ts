import { waitFor, type Client } from '../client';
import { makeApplicant, type Rng } from '../random';
import type { Report } from '../report';

/**
 * Scenario 1: "An applicant pays. The gateway times out, then sends the
 * success callback twice, one of them an hour late."
 *
 * Part A is that sentence, plus the create-order timeout that usually comes
 * with it. Parts B to D cover the related ways a fee can go wrong:
 *   B  retry after a misleading status -> two captures -> exactly one refund
 *   C  callback lost entirely -> reconciliation settles it
 *   D  waived applicant -> settled without the gateway
 */
export const title = 'Payment: gateway timeouts, duplicate and late callbacks, retry and refund';

const HOUR = 60 * 60_000;

export async function run(ctx: { client: Client; rng: Rng; report: Report; runId: string }): Promise<void> {
  const { client, rng, report } = ctx;
  let applicantNo = 0;

  /** Submit an application and wait until payments has created its fee (via the event). */
  async function newApplicant(feeWaiver: boolean) {
    const data = makeApplicant(rng, { feeWaiver });
    const r = await client.submitApplication(data, `${ctx.runId}-${applicantNo++}`);
    if (r.status !== 201) throw new Error(`submit application failed: ${r.status} ${JSON.stringify(r.body)}`);
    const id: string = r.body.id;
    await waitFor('fee record created from ApplicationSubmitted', async () => (await client.getFee(id)).status === 200);
    return id;
  }
  const fee = async (id: string) => (await client.getFee(id)).body;
  const eligible = (id: string) =>
    waitFor('application ELIGIBLE (FeeSettled consumed)', async () => (await client.getApplication(id)).body.status === 'ELIGIBLE')
      .then(() => true)
      .catch(() => false);

  // ---------------------------------------------------------------- Part A
  {
    const id = await newApplicant(false);

    // The gateway accepts the order but answers too late (payments gives up after 2s).
    await client.setGatewayFaults({ createDelayMs: 4000 });
    const first = await client.pay(id);
    report.step('A1 first pay attempt: gateway times out creating the order (504)', first.status === 504, first);
    await client.setGatewayFaults({});

    // The applicant retries: payments asks the gateway about the earlier order and reuses it.
    const second = await client.pay(id);
    report.step(
      'A2 retry reuses the order the gateway did create (no second order)',
      second.status === 200 && second.body.reused === true && second.body.merchantOrderId === first.body?.merchantOrderId,
      second,
    );

    // The applicant pays; the gateway's answer times out; it sends the success callback twice, one held back.
    await client.setGatewayFaults({ captureDelayMs: 4000, callbackCount: 2, delayOneCallback: true });
    const captured = await client.capture(second.body.gatewayOrderId, 2000);
    report.step('A3 applicant pays; the gateway response times out', captured.timedOut, captured);
    await client.setGatewayFaults({});

    const paid = await waitFor('fee PAID', async () => (await fee(id)).status === 'PAID').catch(() => false);
    report.step('A4 first success callback settles the fee', paid === true, await fee(id));

    // An hour later the second callback arrives.
    await client.advanceClock(HOUR);
    const released = await client.releaseDelayedCallbacks();
    report.step('A5 the late callback is delivered an hour later', released.body?.released === 1, released.body);

    const after = await waitFor('late callback recorded', async () => {
      const f = await fee(id);
      return f.orders.find((o: any) => o.merchantOrderId === second.body.merchantOrderId)?.callbacksProcessed === 2 && f;
    }).catch(() => fee(id));
    report.step(
      'A6 the late duplicate changes nothing: still PAID, one capture, no refund',
      after.status === 'PAID' && after.orders.filter((o: any) => o.status === 'CAPTURED').length === 1 && after.refunds.length === 0,
      after,
    );
    report.step('A7 allocation hears FeeSettled once and marks the application ELIGIBLE', await eligible(id));
  }

  // ---------------------------------------------------------------- Part B
  {
    const id = await newApplicant(false);
    const order1 = (await client.pay(id)).body;

    // Applicant pays order 1. Its callback is held back and the gateway's status query wrongly says FAILED.
    await client.setGatewayFaults({ delayOneCallback: true, statusDisagree: 'FAILED' });
    await client.capture(order1.gatewayOrderId);

    const retry = await client.pay(id);
    report.step(
      'B1 retry: gateway says order 1 FAILED, so a new order 2 is opened',
      retry.status === 200 && retry.body.reused === false && retry.body.gatewayOrderId !== order1.gatewayOrderId,
      retry,
    );
    await client.setGatewayFaults({});
    await client.capture(retry.body.gatewayOrderId);
    const paidBy2 = await waitFor('paid by order 2', async () => (await fee(id)).paidOrderId === retry.body.merchantOrderId).catch(() => false);
    report.step('B2 order 2 is captured and pays the fee', paidBy2 === true, await fee(id));

    // An hour later, order 1's capture arrives: the applicant has been charged twice.
    await client.advanceClock(HOUR);
    await client.releaseDelayedCallbacks();
    await waitFor('refund requested', async () => (await fee(id)).refunds.length > 0).catch(() => false);
    await client.processRefundsNow();
    await client.processRefundsNow(); // a second pass must not refund again

    const f = await fee(id);
    report.step(
      'B3 the extra charge (order 1) is refunded exactly once; order 2 is kept',
      f.status === 'PAID' &&
        f.paidOrderId === retry.body.merchantOrderId &&
        f.refunds.length === 1 &&
        f.refunds[0].merchantOrderId === order1.merchantOrderId &&
        f.refunds[0].status === 'REFUNDED',
      f,
    );
    report.step('B4 application ELIGIBLE', await eligible(id));
  }

  // ---------------------------------------------------------------- Part C
  {
    const id = await newApplicant(false);
    const order = (await client.pay(id)).body;
    await client.setGatewayFaults({ callbackCount: 0 }); // the callback is lost
    await client.capture(order.gatewayOrderId);
    await client.setGatewayFaults({});
    report.step('C1 capture without a callback leaves the fee PENDING', (await fee(id)).status === 'PENDING');

    await client.advanceClock(30 * 60_000); // past the 15-minute reconciliation threshold
    await client.reconcileNow();
    const paid = await waitFor('fee PAID', async () => (await fee(id)).status === 'PAID').catch(() => false);
    report.step('C2 reconciliation finds the capture via the status query and settles the fee', paid === true, await fee(id));
    report.step('C3 application ELIGIBLE', await eligible(id));
  }

  // ---------------------------------------------------------------- Part D
  {
    const id = await newApplicant(true);
    const f = await fee(id);
    report.step('D1 waived applicant: fee WAIVED, no gateway order', f.status === 'WAIVED' && f.orders.length === 0, f);
    const r = await client.pay(id);
    report.step('D2 paying a waived fee is a no-op', r.status === 200 && r.body.status === 'WAIVED', r);
    report.step('D3 application ELIGIBLE', await eligible(id));
  }
}
