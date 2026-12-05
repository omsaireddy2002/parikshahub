import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express, { type Express } from 'express';
import { hmacSha256Hex, logger, traceMiddleware } from '@pariksha/shared';

/**
 * Payment gateway simulator.
 *
 * Behaves like a simple card/UPI gateway: the merchant (payments service)
 * creates an order, the applicant pays it (capture), the gateway tells the
 * merchant by a signed callback, and the merchant can query status or refund.
 *
 * Fault switches (POST /admin/faults) reproduce what Finance described:
 *   createDelayMs / captureDelayMs  respond slowly (the work is still done), -1 = never respond
 *   callbackCount                   send the success callback N times (0 = lose it)
 *   delayOneCallback                hold the last callback until POST /admin/release-delayed
 *   statusDisagree                  status query reports this instead of CAPTURED
 *
 * It is deliberately permissive about refunds (it only de-duplicates by
 * idempotency key), so a bug that refunds a charge twice shows up in the
 * ledger instead of being hidden by the simulator.
 */

type OrderStatus = 'CREATED' | 'CAPTURED' | 'FAILED';

interface Order {
  gatewayOrderId: string;
  merchantOrderId: string;
  customerRef: string;
  amountPaise: number;
  callbackUrl: string;
  status: OrderStatus;
  gatewayTxnId?: string;
  createdAt: string;
  capturedAt?: string;
}

interface Refund {
  refundId: string;
  idempotencyKey: string;
  gatewayTxnId: string;
  amountPaise: number;
  createdAt: string;
}

interface Callback {
  url: string;
  body: Record<string, unknown>;
}

export interface Faults {
  createDelayMs: number;
  captureDelayMs: number;
  callbackCount: number;
  delayOneCallback: boolean;
  statusDisagree: 'FAILED' | 'CREATED' | 'NOT_FOUND' | null;
}

export const DEFAULT_FAULTS: Faults = {
  createDelayMs: 0,
  captureDelayMs: 0,
  callbackCount: 1,
  delayOneCallback: false,
  statusDisagree: null,
};

interface State {
  orders: Record<string, Order>; // by gatewayOrderId
  byMerchantOrderId: Record<string, string>;
  refunds: Record<string, Refund>; // by idempotencyKey
  held: Callback[]; // delayed callbacks waiting for release
  faults: Faults;
}

const emptyState = (): State => ({ orders: {}, byMerchantOrderId: {}, refunds: {}, held: [], faults: { ...DEFAULT_FAULTS } });

export function createGatewaySimulator(opts: { hmacSecret: string; stateFile?: string; callbackRetryMs?: number }): Express {
  // The simulator's own small store: in memory, saved to a JSON file on every
  // change so a restart of the container does not make the "gateway" forget.
  let state: State = emptyState();
  if (opts.stateFile && fs.existsSync(opts.stateFile)) state = { ...emptyState(), ...JSON.parse(fs.readFileSync(opts.stateFile, 'utf8')) };
  // Written at most every 200 ms: rewriting the whole file on every change made
  // 12,000 objection payments quadratic (Scenario 9). A simulator crash can lose
  // the last 200 ms of its own state; the platform's records are unaffected.
  let saveTimer: NodeJS.Timeout | null = null;
  const save = () => {
    if (!opts.stateFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      fs.writeFileSync(opts.stateFile!, JSON.stringify(state));
    }, 200);
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Simulate a slow gateway: the work is already done, only the answer is late (or never comes). */
  const respondAfter = async (delayMs: number, send: () => void) => {
    if (delayMs < 0) return; // never respond: the caller's timeout fires
    if (delayMs > 0) await sleep(delayMs);
    send();
  };

  /** POST a signed callback, retrying a few times like real gateways do. */
  const deliver = async (cb: Callback) => {
    const raw = JSON.stringify(cb.body);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(cb.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-gateway-signature': hmacSha256Hex(opts.hmacSecret, raw) },
          body: raw,
          signal: AbortSignal.timeout(5000),
        });
        logger.info('callback delivered', { url: cb.url, status: res.status, event: cb.body.event, merchantOrderId: cb.body.merchantOrderId });
        if (res.status < 500) return;
      } catch (err) {
        logger.warn('callback delivery failed', { url: cb.url, attempt, err });
      }
      await sleep((opts.callbackRetryMs ?? 500) * attempt);
    }
  };

  const callbackFor = (order: Order, event: 'payment.captured' | 'payment.failed'): Callback => ({
    url: order.callbackUrl,
    body: {
      event,
      gatewayOrderId: order.gatewayOrderId,
      merchantOrderId: order.merchantOrderId,
      gatewayTxnId: order.gatewayTxnId ?? null,
      amountPaise: order.amountPaise,
      customerRef: order.customerRef,
      occurredAt: new Date().toISOString(),
    },
  });

  /** Send the callback `callbackCount` times; if delayOneCallback, hold the last one. */
  const sendCallbacks = (cb: Callback) => {
    const { callbackCount, delayOneCallback } = state.faults;
    for (let i = 0; i < callbackCount; i++) {
      const isLast = i === callbackCount - 1;
      if (delayOneCallback && isLast) {
        state.held.push(cb);
        save();
      } else {
        void deliver(cb);
      }
    }
  };

  const app = express();
  app.use(express.json());
  app.use(traceMiddleware);

  // ---------------- Merchant API ----------------

  /** Create an order. Idempotent on merchantOrderId. */
  app.post('/orders', async (req, res) => {
    const { merchantOrderId, amountPaise, customerRef, callbackUrl } = req.body ?? {};
    if (typeof merchantOrderId !== 'string' || !Number.isInteger(amountPaise) || typeof callbackUrl !== 'string') {
      res.status(400).json({ error: 'merchantOrderId, amountPaise (integer) and callbackUrl are required' });
      return;
    }
    let order = state.orders[state.byMerchantOrderId[merchantOrderId]];
    if (!order) {
      order = {
        gatewayOrderId: `order_${randomUUID()}`,
        merchantOrderId,
        customerRef: String(customerRef ?? ''),
        amountPaise,
        callbackUrl,
        status: 'CREATED',
        createdAt: new Date().toISOString(),
      };
      state.orders[order.gatewayOrderId] = order;
      state.byMerchantOrderId[merchantOrderId] = order.gatewayOrderId;
      save();
    }
    const o = order;
    await respondAfter(state.faults.createDelayMs, () => res.status(201).json({ gatewayOrderId: o.gatewayOrderId, status: o.status }));
  });

  /** Status by the merchant's own order id (works even if create timed out for the merchant). */
  app.get('/orders/status', (req, res) => {
    const order = state.orders[state.byMerchantOrderId[String(req.query.merchantOrderId ?? '')]];
    if (!order) {
      res.status(404).json({ status: 'NOT_FOUND' });
      return;
    }
    const disagree = order.status === 'CAPTURED' ? state.faults.statusDisagree : null;
    if (disagree === 'NOT_FOUND') {
      res.status(404).json({ status: 'NOT_FOUND' });
      return;
    }
    if (disagree) {
      res.json({ status: disagree, gatewayOrderId: order.gatewayOrderId, amountPaise: order.amountPaise });
      return;
    }
    res.json({ status: order.status, gatewayOrderId: order.gatewayOrderId, gatewayTxnId: order.gatewayTxnId, amountPaise: order.amountPaise });
  });

  /** Refund a captured transaction. De-duplicated only by idempotencyKey (see header comment). */
  app.post('/refunds', (req, res) => {
    const { gatewayTxnId, amountPaise, idempotencyKey } = req.body ?? {};
    if (typeof gatewayTxnId !== 'string' || !Number.isInteger(amountPaise) || typeof idempotencyKey !== 'string') {
      res.status(400).json({ error: 'gatewayTxnId, amountPaise and idempotencyKey are required' });
      return;
    }
    const captured = Object.values(state.orders).some((o) => o.gatewayTxnId === gatewayTxnId);
    if (!captured) {
      res.status(404).json({ error: 'unknown transaction' });
      return;
    }
    let refund = state.refunds[idempotencyKey];
    if (!refund) {
      refund = { refundId: `rfnd_${randomUUID()}`, idempotencyKey, gatewayTxnId, amountPaise, createdAt: new Date().toISOString() };
      state.refunds[idempotencyKey] = refund;
      save();
    }
    res.status(201).json({ refundId: refund.refundId, status: 'REFUNDED' });
  });

  // ---------------- Applicant side (the "payment page") ----------------

  /** The applicant pays the order. Capturing twice does not charge twice. */
  app.post('/orders/:gatewayOrderId/capture', async (req, res) => {
    const order = state.orders[req.params.gatewayOrderId];
    if (!order) {
      res.status(404).json({ error: 'unknown order' });
      return;
    }
    if (order.status === 'CREATED') {
      order.status = 'CAPTURED';
      order.gatewayTxnId = `txn_${randomUUID()}`;
      order.capturedAt = new Date().toISOString();
      save();
      sendCallbacks(callbackFor(order, 'payment.captured'));
    }
    await respondAfter(state.faults.captureDelayMs, () =>
      res.json({ status: order.status, gatewayTxnId: order.gatewayTxnId }),
    );
  });

  /** The applicant's payment is declined. */
  app.post('/orders/:gatewayOrderId/fail', (req, res) => {
    const order = state.orders[req.params.gatewayOrderId];
    if (!order || order.status !== 'CREATED') {
      res.status(409).json({ error: 'order is not open' });
      return;
    }
    order.status = 'FAILED';
    save();
    sendCallbacks(callbackFor(order, 'payment.failed'));
    res.json({ status: order.status });
  });

  // ---------------- Admin (fault injection and inspection) ----------------

  app.get('/admin/faults', (_req, res) => {
    res.json(state.faults);
  });

  /** Replace the fault settings. Fields not sent go back to their defaults. */
  app.post('/admin/faults', (req, res) => {
    const b = (req.body ?? {}) as Partial<Faults>;
    state.faults = {
      createDelayMs: Number.isFinite(b.createDelayMs) ? Number(b.createDelayMs) : DEFAULT_FAULTS.createDelayMs,
      captureDelayMs: Number.isFinite(b.captureDelayMs) ? Number(b.captureDelayMs) : DEFAULT_FAULTS.captureDelayMs,
      callbackCount: Number.isInteger(b.callbackCount) && b.callbackCount! >= 0 ? b.callbackCount! : DEFAULT_FAULTS.callbackCount,
      delayOneCallback: b.delayOneCallback === true,
      statusDisagree: ['FAILED', 'CREATED', 'NOT_FOUND'].includes(b.statusDisagree as string) ? b.statusDisagree! : null,
    };
    save();
    logger.info('gateway faults set', { faults: state.faults });
    res.json(state.faults);
  });

  app.delete('/admin/faults', (_req, res) => {
    state.faults = { ...DEFAULT_FAULTS };
    save();
    res.json(state.faults);
  });

  /** Deliver every held ("an hour late") callback now. */
  app.post('/admin/release-delayed', async (_req, res) => {
    const held = state.held;
    state.held = [];
    save();
    await Promise.all(held.map(deliver));
    res.json({ released: held.length });
  });

  /** Money as the gateway sees it, per customer: every capture and every refund. */
  app.get('/admin/ledger', (req, res) => {
    const only = req.query.customerRef ? String(req.query.customerRef) : undefined;
    const customers = new Map<string, { customerRef: string; captures: unknown[]; refunds: unknown[] }>();
    const entry = (ref: string) => {
      if (!customers.has(ref)) customers.set(ref, { customerRef: ref, captures: [], refunds: [] });
      return customers.get(ref)!;
    };
    const txnOwner = new Map<string, string>();
    for (const o of Object.values(state.orders)) {
      if (o.status !== 'CAPTURED' || (only && o.customerRef !== only)) continue;
      txnOwner.set(o.gatewayTxnId!, o.customerRef);
      entry(o.customerRef).captures.push({ gatewayTxnId: o.gatewayTxnId, merchantOrderId: o.merchantOrderId, amountPaise: o.amountPaise });
    }
    for (const r of Object.values(state.refunds)) {
      const ref = txnOwner.get(r.gatewayTxnId);
      if (!ref) continue;
      entry(ref).refunds.push({ gatewayTxnId: r.gatewayTxnId, refundId: r.refundId, amountPaise: r.amountPaise });
    }
    res.json({ customers: [...customers.values()] });
  });

  /** Wipe everything (tests only). */
  app.post('/admin/reset', (_req, res) => {
    state = emptyState();
    save();
    res.json({ reset: true });
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'payment-gateway' });
  });

  return app;
}
