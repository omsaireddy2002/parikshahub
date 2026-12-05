import Redis from 'ioredis';

/**
 * Create a Redis connection. BullMQ requires maxRetriesPerRequest: null so a
 * blocking worker connection is not dropped while Redis is briefly unavailable;
 * commands wait for the reconnect instead of failing.
 */
export function createRedis(url = process.env.REDIS_URL ?? 'redis://localhost:6379'): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
