import { Hono } from 'hono';
import { db } from '@cortex/db';
import { sql } from 'drizzle-orm';

export const health = new Hono();

health.get('/', async (c) => {
  try {
    await db.execute(sql`SELECT 1`);
    return c.json({ status: 'ok', db: 'connected', ts: new Date().toISOString() });
  } catch (err) {
    return c.json({ status: 'error', message: String(err) }, 500);
  }
});
