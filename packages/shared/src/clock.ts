import type Redis from 'ioredis';
import { Router } from 'express';
import { logger } from './logger';

/**
 * A clock the system can be told about.
 *
 * Business code must call `now()` instead of `new Date()`. In production the
 * offset is always 0, so `now()` is real time. In tests and demos an admin can
 * shift the clock (e.g. "pretend it is 09:59:58 on result day") to test
 * publication minutes and deadlines without waiting.
 *
 * The offset is stored in Redis so every process (services AND workers) agrees
 * on the time. Each process keeps a cached copy refreshed every second, which
 * keeps `now()` synchronous and cheap.
 */

const REDIS_KEY = 'pariksha:clock:offsetMs';
let offsetMs = 0;

export function now(): Date {
  return new Date(Date.now() + offsetMs);
}

export function getClockOffsetMs(): number {
  return offsetMs;
}

/** Only for tests that do not have Redis: set this process's offset directly. */
export function setLocalClockOffset(ms: number): void {
  offsetMs = ms;
}

export async function setClockOffset(redis: Redis, ms: number): Promise<void> {
  await redis.set(REDIS_KEY, String(ms));
  offsetMs = ms;
}

export async function resetClock(redis: Redis): Promise<void> {
  await redis.del(REDIS_KEY);
  offsetMs = 0;
}

async function refresh(redis: Redis): Promise<void> {
  const raw = await redis.get(REDIS_KEY);
  offsetMs = raw ? Number(raw) : 0;
}

/** Keep this process's cached offset in step with Redis. Returns a stop function. */
export function startClockSync(redis: Redis, intervalMs = 1000): () => void {
  const tick = () => refresh(redis).catch((err) => logger.warn('clock sync failed', { err }));
  void tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function devRoutesEnabled(): boolean {
  return process.env.ENABLE_DEV_ROUTES === 'true';
}

/**
 * Admin routes to read and move the clock. Mounted only when
 * ENABLE_DEV_ROUTES=true, so production deployments cannot move time.
 *
 *   GET    /admin/clock                       -> current time and offset
 *   POST   /admin/clock  {"now": "<ISO>"}     -> jump to that instant
 *   POST   /admin/clock  {"offsetMs": 60000}  -> shift by a fixed amount
 *   DELETE /admin/clock                       -> back to real time
 */
export function clockRouter(redis: Redis): Router {
  const router = Router();

  router.get('/admin/clock', (_req, res) => {
    res.json({ now: now().toISOString(), offsetMs });
  });

  router.post('/admin/clock', async (req, res) => {
    const body = (req.body ?? {}) as { now?: string; offsetMs?: number };
    let target: number;
    if (typeof body.now === 'string' && !Number.isNaN(Date.parse(body.now))) {
      target = Date.parse(body.now) - Date.now();
    } else if (typeof body.offsetMs === 'number' && Number.isFinite(body.offsetMs)) {
      target = Math.trunc(body.offsetMs);
    } else {
      res.status(400).json({ error: 'send {"now": "<ISO timestamp>"} or {"offsetMs": <number>}' });
      return;
    }
    await setClockOffset(redis, target);
    logger.info('test clock moved', { offsetMs: target });
    res.json({ now: now().toISOString(), offsetMs });
  });

  router.delete('/admin/clock', async (_req, res) => {
    await resetClock(redis);
    logger.info('test clock reset');
    res.json({ now: now().toISOString(), offsetMs });
  });

  return router;
}
