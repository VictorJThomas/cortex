import { createMiddleware } from 'hono/factory';
import { getCookie } from 'hono/cookie';
import { db, sessions, users } from '@cortex/db';
import { eq, gt, and } from 'drizzle-orm';

export type AuthVariables = {
  Variables: {
    user: { id: string; email: string; name: string | null };
  };
};

export const requireAuth = createMiddleware<AuthVariables>(async (c, next) => {
  const token =
    getCookie(c, 'authjs.session-token') ??
    getCookie(c, '__Secure-authjs.session-token');

  if (!token) return c.json({ error: 'Unauthorized' }, 401);

  const [row] = await db
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(and(eq(sessions.sessionToken, token), gt(sessions.expires, new Date())))
    .limit(1);

  if (!row) return c.json({ error: 'Unauthorized' }, 401);

  c.set('user', { id: row.user.id, email: row.user.email!, name: row.user.name });
  await next();
});
