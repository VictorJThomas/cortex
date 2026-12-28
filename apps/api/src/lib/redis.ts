import Redis from 'ioredis';
import { redisUrl, logRedisErrors } from '@cortex/queue';

// Single shared ioredis client for rate limiting and the /health ping.
// @cortex/queue only exports a BullMQ ConnectionOptions object, not a client.
export const redis = logRedisErrors(new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  lazyConnect: false,
}), 'api');

// The clients hold a command until Redis is back, so without a deadline a request would hang.
// The command is not withdrawn: it can still run later.
export function withRedisDeadline<T>(command: Promise<T>, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis did not answer in time')), ms);
  });
  return Promise.race([command, late]).finally(() => clearTimeout(timer));
}
