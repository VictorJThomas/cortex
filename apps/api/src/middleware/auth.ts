import { createMiddleware } from 'hono/factory';
import { getCookie } from 'hono/cookie';
import { db, sessions, users, workspaces, workspaceMembers, eq, gt, and } from '@cortex/db';

export type AuthVariables = {
  Variables: {
    user: { id: string; email: string; name: string | null };
    workspaceId: string;
  };
};

// Every authenticated user must own a workspace — downstream middleware (rate
// limiting, usage caps) and routes treat a missing workspaceId as Unauthorized.
// New users were never provisioned one, so anyone but the seeded owner got 401
// on the first write. Provision lazily + idempotently here, covering both new
// signups and already-broken existing users on their next request. Slug is keyed
// on the user id so concurrent requests converge on one row instead of racing.
async function ensureWorkspace(user: { id: string; name: string | null }): Promise<string> {
  const existing = (await db
    .select({ id: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, user.id))
    .limit(1))[0]?.id;
  if (existing) return existing;

  const slug = `ws-${user.id}`;
  const [created] = await db
    .insert(workspaces)
    .values({ ownerId: user.id, name: `${user.name ?? 'My'} workspace`, slug })
    .onConflictDoNothing({ target: workspaces.slug })
    .returning({ id: workspaces.id });

  const workspaceId = created?.id
    ?? (await db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.slug, slug))
        .limit(1))[0]!.id;

  await db
    .insert(workspaceMembers)
    .values({ workspaceId, userId: user.id, role: 'owner' })
    .onConflictDoNothing();

  return workspaceId;
}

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
  // still a member, else provision/fetch their personal workspace.
  const active = row.user.activeWorkspaceId
    ? (await db
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.userId, row.user.id), eq(workspaceMembers.workspaceId, row.user.activeWorkspaceId)))
        .limit(1))[0]?.id
    : undefined;
  const workspaceId = active ?? await ensureWorkspace(row.user);
  c.set('workspaceId', workspaceId);

  await next();
});
