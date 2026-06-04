import Redis from 'ioredis';

// Single shared ioredis client for rate limiting and the /health ping.
// @cortex/queue only exports a BullMQ ConnectionOptions object, not a client.
export const redis = new Redis(process.env.REDIS_URL!, {
  maxRetriesPerRequest: null,
  lazyConnect: false,
});
