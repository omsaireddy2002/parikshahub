import express, { type Express } from 'express';
import { departmentSecret, logger, now, verifyWebhook } from '@pariksha/shared';

/**
 * Department endpoint simulator: 40 recruiting departments, each receiving
 * signed notifications at POST /departments/:code/notifications.
 *
 * Each department does what docs/events.md asks a department to do:
 *   1. check the timestamp is within 5 minutes and the HMAC signature is valid
 *      (otherwise 401: tampered or replayed with a new timestamp),
 *   2. ignore a revision it has already processed or that is older than the
 *      last one (answers 200 so the sender stops; counted as "ignored"),
 *   3. record the revision.
 *
 * Fault switch: POST /admin/faults { department, downForMs } makes one
 * department answer 503 until (shared clock) now + downForMs, so "down for a
 * day" can be tested by moving the clock. { department, downForMs: 0 } clears it.
 * Inspection: GET /admin/received, POST /admin/reset.
 */

interface Received {
  revisionNo: number;
  deliveryId: string;
  changedSincePrevious: boolean;
  selected: number;
  receivedAt: string;
}

export function createDepartmentSimulator(opts: { secretSeed: string; departments: number }): Express {
  const codes = Array.from({ length: opts.departments }, (_, i) => `DEPT-${String(i + 1).padStart(2, '0')}`);
  let received = new Map<string, Received[]>();
  let downUntil = new Map<string, number>();
  let counters = { rejected: 0, ignored: 0, downErrors: 0 };

  const app = express();
  // Keep the raw bytes: the signature covers exactly what was sent.
  app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => void ((req as { rawBody?: Buffer }).rawBody = buf) }));

  app.get('/health', (_req, res) => void res.json({ status: 'ok', service: 'department-sim' }));

  app.post('/departments/:code/notifications', (req, res) => {
    const code = req.params.code;
    if (!codes.includes(code)) return void res.status(404).json({ error: 'unknown department' });
    const until = downUntil.get(code);
    if (until && now().getTime() < until) {
      counters.downErrors++;
      return void res.status(503).json({ error: 'department system unavailable' });
    }
    const raw = (req as { rawBody?: Buffer }).rawBody?.toString('utf8') ?? '';
    const check = verifyWebhook(departmentSecret(opts.secretSeed, code), raw, req.header('x-ph-timestamp'), req.header('x-ph-signature'));
    if (!check.ok) {
      counters.rejected++;
      logger.warn('department rejected a notification', { code, reason: check.reason });
      return void res.status(401).json({ error: check.reason });
    }
    const body = req.body as { deliveryId: string; revisionNo: number; changedSincePrevious: boolean; selected: unknown[] };
    const list = received.get(code) ?? [];
    const last = list.at(-1)?.revisionNo ?? 0;
    if (body.revisionNo <= last) {
      counters.ignored++;
      return void res.status(200).json({ outcome: 'ignored', reason: 'revision already processed or older than the last one', lastRevision: last });
    }
    list.push({ revisionNo: body.revisionNo, deliveryId: body.deliveryId, changedSincePrevious: body.changedSincePrevious, selected: body.selected.length, receivedAt: new Date().toISOString() });
    received.set(code, list);
    res.status(200).json({ outcome: 'accepted', revisionNo: body.revisionNo });
  });

  app.post('/admin/faults', (req, res) => {
    const { department, downForMs } = (req.body ?? {}) as { department?: string; downForMs?: number };
    if (!department || !codes.includes(department)) return void res.status(400).json({ error: 'department (e.g. DEPT-07) is required' });
    if (!downForMs) downUntil.delete(department);
    else downUntil.set(department, now().getTime() + downForMs);
    res.json({ department, downUntil: downUntil.has(department) ? new Date(downUntil.get(department)!).toISOString() : null });
  });

  app.get('/admin/received', (_req, res) => {
    res.json({ ...counters, departments: Object.fromEntries(codes.map((c) => [c, received.get(c) ?? []])) });
  });

  app.post('/admin/reset', (_req, res) => {
    received = new Map();
    downUntil = new Map();
    counters = { rejected: 0, ignored: 0, downErrors: 0 };
    res.json({ reset: true });
  });

  return app;
}
