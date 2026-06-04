import { createMiddleware } from 'hono/factory';
import { getCookie } from 'hono/cookie';
import { db, sessions, users, workspaceMembers, eq, gt, and } from '@cortex/db';

export type AuthVariables = {
  Variables: {
    user: { id: string; email: string; name: string | null };
    workspaceId: string;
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

  // Resolve the active workspace: prefer the user's saved choice if they are
  // still a member, else fall back to any membership.
  const active = row.user.activeWorkspaceId
    ? (await db
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.userId, row.user.id), eq(workspaceMembers.workspaceId, row.user.activeWorkspaceId)))
        .limit(1))[0]?.id
    : undefined;
  const workspaceId = active
    ?? (await db
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, row.user.id))
        .limit(1))[0]?.id;
  if (workspaceId) c.set('workspaceId', workspaceId);

  await next();
});
