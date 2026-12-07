import { Redis } from 'ioredis';

/**
 * BullMQ requires `maxRetriesPerRequest: null`. Workers park on blocking commands that wait for
 * jobs; with a retry limit, a brief Redis hiccup would make those commands *fail* (and the worker
 * stop consuming) instead of transparently reconnecting and resuming.
 */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
