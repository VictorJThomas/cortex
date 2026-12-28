import { createMiddleware } from 'hono/factory';
import type { AuthVariables } from './auth';
import { redis, withRedisDeadline } from '../lib/redis';

type RateLimitOptions = {
  name: string;
  windowSeconds: number;
  maxRequests: number;
};

// Sliding-window log via a Redis sorted set. Atomically: drop entries older than
// the window, count what remains, add the current request, set a TTL. Returns
// the post-insert count so the caller can compare against the limit.
const SLIDING_WINDOW = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count < limit then
  redis.call('ZADD', key, now, now .. '-' .. math.random())
end
redis.call('PEXPIRE', key, window)
return count
`;

export function rateLimit(opts: RateLimitOptions) {
  const windowMs = opts.windowSeconds * 1000;
  return createMiddleware<AuthVariables>(async (c, next) => {
    const workspaceId = c.get('workspaceId');
    if (!workspaceId) return c.json({ error: 'Unauthorized' }, 401);

    const key = `rl:${opts.name}:${workspaceId}`;
    const now = Date.now();
    let count: number;
    try {
      count = (await withRedisDeadline(redis.eval(SLIDING_WINDOW, 1, key, now, windowMs, opts.maxRequests))) as number;
    } catch (err) {
      c.get('log')?.error({ limit: opts.name, message: (err as Error).message }, 'rate limit unavailable');
      return c.json({ error: 'The service is temporarily unavailable. Try again in a moment.' }, 503);
    }

    const remaining = Math.max(0, opts.maxRequests - count - 1);
    c.header('X-RateLimit-Limit', String(opts.maxRequests));
    c.header('X-RateLimit-Remaining', String(remaining));

    if (count >= opts.maxRequests) {
      const retryAfter = opts.windowSeconds;
      c.header('Retry-After', String(retryAfter));
      c.get('log')?.warn({ limit: opts.name, workspaceId }, 'rate limit hit');
      return c.json({ error: 'Rate limit exceeded. Please slow down.' }, 429);
    }

    await next();
  });
}
