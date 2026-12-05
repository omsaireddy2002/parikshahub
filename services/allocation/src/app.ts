import type Redis from 'ioredis';
import { createServiceApp } from '@pariksha/shared';
import { publicView, submitApplication, validateApplication } from './applications';
import type { Db } from './db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAllocationApp(opts: { db: Db; redis: Redis }) {
  const { db } = opts;
  return createServiceApp({
    service: 'allocation',
    db,
    redis: opts.redis,
    registerRoutes: (app) => {
      /** Submit an application. Send Idempotency-Key to make retries safe. */
      app.post('/applications', async (req, res) => {
        const parsed = validateApplication(req.body);
        if (!parsed.ok) {
          res.status(400).json({ error: 'invalid application', details: parsed.errors });
          return;
        }
        const key = req.header('idempotency-key') || undefined;
        if (key && key.length > 200) {
          res.status(400).json({ error: 'Idempotency-Key too long' });
          return;
        }
        const { application, created } = await submitApplication(db, parsed.value, key);
        res.status(created ? 201 : 200).json(publicView(application));
      });

      app.get('/applications/:id', async (req, res) => {
        if (!UUID.test(req.params.id)) {
          res.status(400).json({ error: 'invalid id' });
          return;
        }
        const application = await db.application.findUnique({ where: { id: req.params.id } });
        if (!application) {
          res.status(404).json({ error: 'not found' });
          return;
        }
        res.json(publicView(application));
      });
    },
  });
}
