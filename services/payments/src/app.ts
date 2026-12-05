import type Redis from 'ioredis';
import { allow, createServiceApp, devRoutesEnabled, ownApplicantOnly, type RawBodyRequest } from '@pariksha/shared';
import { EXAM_FEE, OBJECTION, type PaymentsConfig } from './config';
import type { Db } from './db';
import { UUID, feeView, handleGatewayCallback } from './fees';
import type { GatewayClient } from './gateway';
import { checkInvariants } from './invariants';
import { objectionMoney } from './objections';
import { pay } from './pay';
import { processRefunds, reconcileStaleOrders } from './reconcile';

export function createPaymentsApp(opts: { db: Db; redis: Redis; gateway: GatewayClient; config: PaymentsConfig }) {
  const { db, gateway, config } = opts;

  return createServiceApp({
    service: 'payments',
    db,
    redis: opts.redis,
    registerRoutes: (app) => {
      /** Start (or resume) paying the exam fee. Safe to call repeatedly. */
      app.post('/fees/:applicantId/pay', allow('CANDIDATE'), ownApplicantOnly('applicantId'), async (req, res) => {
        if (!UUID.test(req.params.applicantId)) {
          res.status(400).json({ error: 'invalid applicantId' });
          return;
        }
        // Body { purpose: 'OBJECTION', reference: '{keyVersionId}:{question}' } pays an objection fee;
        // no body pays the exam fee. Same flow, same safeguards against double charging.
        const b = (req.body ?? {}) as { purpose?: unknown; reference?: unknown };
        const what = b.purpose === OBJECTION && typeof b.reference === 'string' ? { purpose: OBJECTION, reference: b.reference } : { purpose: EXAM_FEE, reference: '' };
        const result = await pay(db, gateway, config, String(req.params.applicantId), what);
        switch (result.kind) {
          case 'not_found':
            // Usually: the application was just submitted and the event has not arrived yet.
            res.status(404).json({ error: 'fee not found yet; retry shortly' });
            return;
          case 'settled':
            res.json({ status: result.status });
            return;
          case 'awaiting_payment':
            res.json({
              status: 'AWAITING_PAYMENT',
              merchantOrderId: result.merchantOrderId,
              gatewayOrderId: result.gatewayOrderId,
              reused: result.reused,
            });
            return;
          case 'gateway_timeout':
            res.status(504).json({ error: 'gateway timed out; retry and we will check the earlier order first', merchantOrderId: result.merchantOrderId });
            return;
          case 'gateway_unavailable':
            res.status(503).json({ error: 'cannot confirm an earlier payment attempt; retry later' });
            return;
        }
      });

      app.get('/fees/:applicantId', allow('CANDIDATE', 'FINANCE', 'HELPDESK'), ownApplicantOnly('applicantId'), async (req, res) => {
        if (!UUID.test(req.params.applicantId)) {
          res.status(400).json({ error: 'invalid applicantId' });
          return;
        }
        const view = await feeView(db, req.params.applicantId);
        if (!view) {
          res.status(404).json({ error: 'not found' });
          return;
        }
        res.json(view);
      });

      /** The candidate's objection fees (one per question objected to), with refunds. */
      app.get('/fees/:applicantId/objections', allow('CANDIDATE', 'FINANCE', 'HELPDESK'), ownApplicantOnly('applicantId'), async (req, res) => {
        if (!UUID.test(String(req.params.applicantId))) return void res.status(400).json({ error: 'invalid applicantId' });
        const fees = await db.fee.findMany({
          where: { applicantId: String(req.params.applicantId), purpose: OBJECTION },
          orderBy: { reference: 'asc' },
          include: { refunds: { select: { kind: true, status: true, amountPaise: true, reason: true } } },
        });
        res.json(fees.map((f) => ({ reference: f.reference, amountPaise: f.amountPaise, status: f.status, refunds: f.refunds })));
      });

      /** FINANCE: objection money per question: fees, paid, decision, upheld refunds requested and sent. */
      app.get('/finance/objections', allow('FINANCE', 'CONTROLLER'), async (_req, res) => {
        res.json(await objectionMoney(db));
      });

      /** Called by the payment gateway. Signed with HMAC-SHA256 over the raw body. */
      app.post('/gateway/callback', async (req, res) => {
        const raw = (req as RawBodyRequest).rawBody?.toString('utf8') ?? '';
        const { httpStatus, outcome } = await handleGatewayCallback(db, config, raw, req.header('x-gateway-signature'), req.body);
        res.status(httpStatus).json({ outcome });
      });

      /** FINANCE: the latest fees and refunds, with counts. */
      app.get('/finance/overview', allow('FINANCE', 'CONTROLLER'), async (_req, res) => {
        const [byStatus, refunds, recent] = await Promise.all([
          db.fee.groupBy({ by: ['status'], _count: true }),
          db.refund.findMany({ orderBy: { createdAt: 'desc' }, take: 50 }),
          db.fee.findMany({ orderBy: { updatedAt: 'desc' }, take: 50, include: { orders: { select: { id: true, status: true, gatewayTxnId: true } } } }),
        ]);
        res.json({
          feesByStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count])),
          refunds: refunds.map((r) => ({ gatewayTxnId: r.gatewayTxnId, amountPaise: r.amountPaise, status: r.status, reason: r.reason, attempts: r.attempts, createdAt: r.createdAt })),
          recentFees: recent.map((f) => ({ applicantId: f.applicantId, status: f.status, amountPaise: f.amountPaise, settledAt: f.settledAt, orders: f.orders })),
        });
      });

      app.get(['/internal/invariants', '/invariants'], allow('FINANCE', 'CONTROLLER'), async (_req, res) => {
        const checks = await checkInvariants(db);
        res.json({ service: 'payments', passed: checks.every((c) => c.passed), checks });
      });

      if (devRoutesEnabled()) {
        // Run one pass now instead of waiting for the worker's schedule.
        app.post('/admin/reconcile', allow('FINANCE'), async (_req, res) => {
          res.json(await reconcileStaleOrders(db, gateway, config.reconcileAfterMs));
        });
        app.post('/admin/process-refunds', allow('FINANCE'), async (_req, res) => {
          res.json(await processRefunds(db, gateway));
        });
      }
    },
  });
}
