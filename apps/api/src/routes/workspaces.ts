import { Hono } from 'hono';
import { db, workspaces, workspaceMembers, workspaceUsage, users, eq, and, sql } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { DAILY_CAP_USD, HOLD_PREFIX } from '../lib/usage';
import { isUuid } from '../lib/ids';

export const workspacesRoute = new Hono<AuthVariables>();
workspacesRoute.use('*', requireAuth);

// Membership check helper. Returns the role if the user belongs, else undefined.
async function membershipRole(userId: string, workspaceId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, workspaceId)))
    .limit(1);
  return row?.role;
}

// GET /workspaces — list the caller's workspaces + the active one.
workspacesRoute.get('/', async (c) => {
  const user = c.get('user');
  const rows = await db
    .select({ id: workspaces.id, name: workspaces.name, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, user.id));
  return c.json({ workspaces: rows, activeWorkspaceId: c.get('workspaceId') ?? null });
});

// PUT /workspaces/active — persist the user's active workspace.
workspacesRoute.put('/active', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const workspaceId = (body as { workspaceId?: string } | null)?.workspaceId;
  if (!workspaceId) return c.json({ error: 'workspaceId required' }, 400);
  if (!isUuid(workspaceId)) return c.json({ error: 'Not found' }, 404);

  const role = await membershipRole(user.id, workspaceId);
  if (!role) return c.json({ error: 'Not found' }, 404);

  await db.update(users).set({ activeWorkspaceId: workspaceId }).where(eq(users.id, user.id));
  return c.json({ ok: true });
});

// GET /workspaces/:id/usage?days=30 — daily spend breakdown + cap.
workspacesRoute.get('/:id/usage', async (c) => {
  const user = c.get('user');
  const param = c.req.param('id');
  const workspaceId = param === 'current' ? c.get('workspaceId') : param;
  if (!workspaceId) return c.json({ error: 'No active workspace' }, 404);
  if (!isUuid(workspaceId)) return c.json({ error: 'Not found' }, 404);

  const role = await membershipRole(user.id, workspaceId);
  if (!role) return c.json({ error: 'Not found' }, 404);

  const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const rows = await db
    .select({ day: workspaceUsage.day, costUsd: workspaceUsage.costUsd, requestCount: workspaceUsage.requestCount })
    .from(workspaceUsage)
    .where(and(
      eq(workspaceUsage.workspaceId, workspaceId),
      sql`${workspaceUsage.day} >= ${cutoff}`,
      // Rows of running turns are not days.
      sql`${workspaceUsage.day} not like ${HOLD_PREFIX + '%'}`,
    ))
    .orderBy(workspaceUsage.day);

  return c.json({ days: rows, dailyCapUsd: DAILY_CAP_USD });
});
