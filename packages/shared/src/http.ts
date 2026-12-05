import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type Redis from 'ioredis';
import { allow } from './auth';
import { clockRouter, devRoutesEnabled } from './clock';
import type { TransactionalClient } from './db';
import { createEvent } from './events';
import { writeOutbox } from './outbox';
import { logger } from './logger';
import { traceMiddleware } from './trace';

/**
 * Build the Express app every service starts from:
 *  - trace ID middleware and a one-line access log per request,
 *  - GET /health that checks this service's own database and Redis,
 *  - dev-only routes (only when ENABLE_DEV_ROUTES=true): the test clock, and
 *    POST /dev/ping, which emits a system.ping event through the outbox so the
 *    whole outbox -> relay -> queue -> consumer path can be checked by hand.
 * The service adds its own routes with `registerRoutes`.
 */
export function createServiceApp(opts: {
  service: string;
  db: TransactionalClient;
  redis: Redis;
  registerRoutes?: (app: Express) => void;
  /** Largest JSON body accepted (default 1 MB; scoring's 20,000-sheet manifests need more). */
  jsonLimit?: string;
  /** Number of trusted proxy hops in front (so req.ip is the client, from X-Forwarded-For). */
  trustProxy?: number;
}): Express {
  const app = express();
  if (opts.trustProxy) app.set('trust proxy', opts.trustProxy);
  // Keep the exact request bytes: signatures (e.g. gateway callbacks) are
  // computed over the raw body, not over re-serialised JSON.
  app.use(
    express.json({
      limit: opts.jsonLimit ?? '1mb',
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );
  app.use(traceMiddleware);
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      logger.info('http request', { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms) });
    });
    next();
  });

  app.get('/health', async (_req, res) => {
    const checks = {
      db: await opts.db.$queryRawUnsafe('SELECT 1').then(() => 'ok', () => 'down'),
      redis: await opts.redis.ping().then(() => 'ok', () => 'down'),
    };
    const ok = Object.values(checks).every((v) => v === 'ok');
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', service: opts.service, ...checks });
  });

  if (devRoutesEnabled()) {
    // The demo clock may be moved by the internal token or a CONTROLLER (the UI's demo panel).
    app.use('/admin/clock', allow('CONTROLLER'));
    app.use(clockRouter(opts.redis));
    app.post('/dev/ping', requireInternalToken, async (_req, res) => {
      const event = createEvent({ type: 'system.ping', version: 1, producer: opts.service, payload: {} });
      await opts.db.$transaction((tx) => writeOutbox(tx, event));
      res.status(202).json({ eventId: event.eventId, traceId: event.traceId });
    });
  }

  opts.registerRoutes?.(app);

  // Last-resort error handler. Client errors raised by Express itself (body
  // too large, malformed JSON) keep their 4xx status; anything else is a 500
  // that is logged with the trace ID and never leaks internals.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      logger.warn('rejected request', { status, err: (err as Error).message });
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    logger.error('unhandled request error', { err });
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

export type RawBodyRequest = Request & { rawBody?: Buffer };

/**
 * Guard for /internal/* endpoints (invariant checks used by the scenario
 * runner). Callers must send x-internal-token matching INTERNAL_TOKEN. If
 * INTERNAL_TOKEN is not set, the endpoints are closed entirely.
 */
export function requireInternalToken(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.INTERNAL_TOKEN;
  if (!expected || req.header('x-internal-token') !== expected) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  next();
}

/** Close resources on SIGTERM/SIGINT so `docker compose stop` is clean. */
export function onShutdown(close: () => Promise<void>): void {
  let closing = false;
  const handler = (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info('shutting down', { signal });
    close()
      .catch((err) => logger.error('error during shutdown', { err }))
      .finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => handler('SIGTERM'));
  process.on('SIGINT', () => handler('SIGINT'));
}
