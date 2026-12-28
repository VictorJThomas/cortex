import { Hono } from 'hono';
import { db, sql } from '@cortex/db';
import { redis, withRedisDeadline } from '../lib/redis';

export const health = new Hono();

type Check = { ok: true; latencyMs: number } | { ok: false; error: string };

async function timed(fn: () => Promise<unknown>): Promise<Check> {
  const start = Date.now();
  try {
    await fn();
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

health.get('/', async (c) => {
  const [dbCheck, redisCheck] = await Promise.all([
    timed(() => db.execute(sql`SELECT 1`)),
    timed(() => withRedisDeadline(redis.ping())),
  ]);

  const ok = dbCheck.ok && redisCheck.ok;
  return c.json(
    {
      ok,
      checks: { db: dbCheck, redis: redisCheck },
      version: process.env.GIT_SHA ?? 'unknown',
      ts: new Date().toISOString(),
    },
    ok ? 200 : 503,
  );
});
