import { Hono } from 'hono';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const me = new Hono<AuthVariables>();

me.use('*', requireAuth);

me.get('/', (c) => {
  return c.json({ user: c.get('user') });
});
