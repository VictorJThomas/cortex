import { Hono } from 'hono';
import { db, conversations, messages, repositories, workspaceMembers, eq, and } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const conversationsRoute = new Hono<AuthVariables>();
conversationsRoute.use('*', requireAuth);

conversationsRoute.get('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  const [authorized] = await db
    .select({ convId: conversations.id })
    .from(conversations)
    .innerJoin(repositories, eq(conversations.repositoryId, repositories.id))
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(conversations.id, id), eq(workspaceMembers.userId, user.id)))
    .limit(1);
  if (!authorized) return c.json({ error: 'Conversation not found' }, 404);

  const msgs = await db.select().from(messages)
    .where(eq(messages.conversationId, id))
    .orderBy(messages.createdAt);
  return c.json({ messages: msgs });
});
