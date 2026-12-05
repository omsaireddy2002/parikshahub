import type Redis from 'ioredis';
import { logger } from '@pariksha/shared';

/**
 * Rate limits for result lookups, kept in Redis so they hold across every
 * results container (decision DR26).
 *
 *  - per IP:          at most PER_IP lookups per minute (fixed one-minute window).
 *                     Generous, because whole colleges and cyber cafes share one IP.
 *  - per roll number: at most FAILURES_PER_ROLL wrong lookups (404) in 15 minutes.
 *                     This is what stops guessing a date of birth: a year has 365
 *                     dates, so 10 tries is a 3% chance per 15 minutes per candidate,
 *                     from any number of IPs.
 *
 * The cost of the per-roll limit: someone who knows a roll number can lock its
 * owner out for 15 minutes by failing on purpose. Accepted: the candidate can
 * still see the result after the window, and the alternative is guessable dates
 * of birth.
 *
 * If Redis is down, lookups are allowed (they are served from the database):
 * availability on result day beats guess protection during an outage.
 */

export const LIMITS = {
  perIpPerMinute: Number(process.env.RESULTS_LOOKUPS_PER_IP_PER_MINUTE ?? 120),
  failuresPerRoll: Number(process.env.RESULTS_FAILED_LOOKUPS_PER_ROLL ?? 10),
  failureWindowSeconds: 15 * 60,
};

export type LimitDecision = { allowed: true } | { allowed: false; reason: 'ip' | 'roll'; retryAfterSeconds: number };

const ipKey = (ip: string, window: number) => `rl:results:ip:${ip}:${window}`;
const rollKey = (roll: string) => `rl:results:fail:${roll}`;

export async function checkLookupLimits(redis: Redis, ip: string, rollNumber: string): Promise<LimitDecision> {
  try {
    const window = Math.floor(Date.now() / 60_000);
    const [[, ipCount], [, failures], [, failTtl]] = (await redis
      .multi()
      .incr(ipKey(ip, window))
      .get(rollKey(rollNumber))
      .ttl(rollKey(rollNumber))
      .exec()) as [unknown, number][];
    if (Number(ipCount) === 1) await redis.expire(ipKey(ip, window), 70);
    if (Number(ipCount) > LIMITS.perIpPerMinute) {
      return { allowed: false, reason: 'ip', retryAfterSeconds: 60 - Math.floor((Date.now() % 60_000) / 1000) };
    }
    if (Number(failures ?? 0) >= LIMITS.failuresPerRoll) {
      return { allowed: false, reason: 'roll', retryAfterSeconds: Math.max(1, Number(failTtl)) };
    }
    return { allowed: true };
  } catch (err) {
    logger.warn('rate limiter unavailable; allowing the lookup', { err: (err as Error).message });
    return { allowed: true };
  }
}

/** Count a failed lookup (wrong date of birth or unknown roll number) against the roll number. */
export async function recordFailedLookup(redis: Redis, rollNumber: string): Promise<void> {
  try {
    const n = await redis.incr(rollKey(rollNumber));
    if (n === 1) await redis.expire(rollKey(rollNumber), LIMITS.failureWindowSeconds);
  } catch {
    // Redis down: nothing to count against.
  }
}
