import { Hono } from 'hono';
import { db, conversations, messages, repositories, workspaceMembers, eq, and, desc } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { isUuid } from '../lib/ids';

export const conversationsRoute = new Hono<AuthVariables>();
conversationsRoute.use('*', requireAuth);

conversationsRoute.get('/', async (c) => {
  const user = c.get('user');
  const repositoryId = c.req.query('repositoryId');
  if (!repositoryId) return c.json({ error: 'repositoryId required' }, 400);
  if (!isUuid(repositoryId)) return c.json({ error: 'Not found' }, 404);

  const [auth] = await db
    .select({ id: repositories.id })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, repositoryId), eq(workspaceMembers.userId, user.id)))
    .limit(1);
  if (!auth) return c.json({ error: 'Not found' }, 404);

  const rows = await db
    .select({
      id: conversations.id,
      title: conversations.title,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
    })
    .from(conversations)
    .where(and(eq(conversations.repositoryId, repositoryId), eq(conversations.userId, user.id)))
    .orderBy(desc(conversations.updatedAt))
    .limit(50);

  return c.json({ conversations: rows });
});

conversationsRoute.get('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  if (!isUuid(id)) return c.json({ error: 'Conversation not found' }, 404);

  // Conversations are private to their creator — workspace membership is not enough.
  const [authorized] = await db
    .select({ convId: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, user.id)))
    .limit(1);
  if (!authorized) return c.json({ error: 'Conversation not found' }, 404);

  const msgs = await db.select().from(messages)
    .where(eq(messages.conversationId, id))
    .orderBy(messages.createdAt);
  return c.json({ messages: msgs });
});
