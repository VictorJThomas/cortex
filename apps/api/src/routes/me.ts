import { Hono } from 'hono';
import { db, accounts, eq, and } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const me = new Hono<AuthVariables>();

me.use('*', requireAuth);

me.get('/', (c) => {
  return c.json({ user: c.get('user') });
});

// Disconnect the GitHub OAuth account: removes the stored token so it can no
// longer be used. Private repos that relied on it will fail to re-clone.
me.delete('/auth/disconnect', async (c) => {
  const user = c.get('user');
  await db.delete(accounts).where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'github')));
  c.get('log')?.info({ userId: user.id }, 'github account disconnected');
  return c.json({ ok: true });
});
