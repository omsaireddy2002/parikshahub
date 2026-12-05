import type Redis from 'ioredis';
import { allow, createServiceApp, devRoutesEnabled, requireInternalToken, userOf, type RawBodyRequest } from '@pariksha/shared';
import { listAlerts } from './alerts';
import type { NotificationsConfig } from './config';
import type { Db } from './db';
import { checkNotificationInvariants } from './invariants';
import { handleReceipt, notificationReport, type Receipt } from './sending';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createNotificationsApp(opts: { db: Db; redis: Redis; config: NotificationsConfig }) {
  const { db, config } = opts;
  return createServiceApp({
    service: 'notifications',
    db,
    redis: opts.redis,
    registerRoutes: (app) => {
      /** Delivery receipts from the SMS / WhatsApp vendors, signed with the shared vendor secret. */
      app.post('/vendors/:vendor/receipts', async (req, res) => {
        const raw = (req as RawBodyRequest).rawBody?.toString('utf8') ?? '';
        const r = await handleReceipt(db, config, raw, req.header('x-vendor-signature'), req.body as Receipt);
        res.status(r.status).json({ outcome: r.outcome });
      });

      /** Revisions this service has been told about (newest first). */
      app.get('/notifications/revisions', allow('CONTROLLER'), async (_req, res) => {
        res.json(await db.revisionNotice.findMany({ orderBy: { revisionNo: 'desc' }, take: 50 }));
      });

      /** sent / delivered / fallback / unreached per channel for one revision (default: the latest). */
      app.get('/notifications/report', allow('CONTROLLER'), async (req, res) => {
        let revisionId = String(req.query.revisionId ?? '');
        if (!revisionId) {
          const latest = await db.revisionNotice.findFirst({ orderBy: { revisionNo: 'desc' } });
          if (!latest) return void res.status(404).json({ error: 'no revision published yet' });
          revisionId = latest.revisionId;
        }
        if (!UUID.test(revisionId)) return void res.status(400).json({ error: 'revisionId must be a uuid' });
        res.json(await notificationReport(db, revisionId));
      });

      /** Department webhook deliveries: status per department and revision. */
      app.get('/departments/deliveries', allow('CONTROLLER'), async (req, res) => {
        const code = req.query.departmentCode ? String(req.query.departmentCode) : undefined;
        const rows = await db.departmentDelivery.findMany({
          where: code ? { departmentCode: code } : {},
          orderBy: [{ departmentCode: 'asc' }, { revisionNo: 'asc' }],
          select: { id: true, departmentCode: true, revisionNo: true, status: true, attempts: true, nextAttemptAt: true, lastError: true, deliveredAt: true },
          take: 2000,
        });
        res.json(rows);
      });

      /** Alerts: a scanning operator sees scanning alerts; a controller sees all. */
      app.get('/alerts', allow('SCANNING_OPERATOR', 'CONTROLLER'), async (req, res) => {
        const role = userOf(req)?.role;
        const audience = role === 'SCANNING_OPERATOR' ? 'SCANNING_OPERATOR' : req.query.audience ? String(req.query.audience) : null;
        res.json(await listAlerts(db, audience));
      });

      app.get(['/internal/invariants', '/invariants'], allow('CONTROLLER'), async (_req, res) => {
        const checks = await checkNotificationInvariants(db);
        res.json({ passed: checks.every((c) => c.passed), checks });
      });

      if (devRoutesEnabled()) {
        /** Test runs start clean (departments are kept: they are configuration). */
        app.post('/dev/notifications/reset', requireInternalToken, async (_req, res) => {
          await db.$executeRawUnsafe('TRUNCATE notifications, revision_notices, department_deliveries, alerts, processed_events');
          res.json({ reset: true });
        });
      }
    },
  });
}
