import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db, repositories, workspaceMembers, accounts, eq, and } from '@cortex/db';
import {
  streamAgent, saveStreamedTurn, loadConversation,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef,
} from '@cortex/agent';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const chatStream = new Hono<AuthVariables>();
chatStream.use('*', requireAuth);

chatStream.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { repositoryId, question, conversationId } = body as {
    repositoryId?: string; question?: string; conversationId?: string;
  };
  if (!repositoryId || !question) {
    return c.json({ error: 'repositoryId and question are required' }, 400);
  }

  const [authorized] = await db
    .select({ repo: repositories })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, repositoryId), eq(workspaceMembers.userId, user.id)))
    .limit(1);
  if (!authorized) return c.json({ error: 'Repository not found' }, 404);

  const [acct] = await db.select().from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'github')))
    .limit(1);

  const priorMessages = conversationId ? await loadConversation(conversationId) : [];

  c.header('X-Accel-Buffering', 'no');
  c.header('Cache-Control', 'no-cache, no-transform');

  return streamSSE(c, async (stream) => {
    const startTs = Date.now();
    const abortController = new AbortController();
    stream.onAbort(() => abortController.abort());

    const gen = streamAgent({
      question,
      tools: [searchCodebase, readFile, listDirectory, searchGithubIssues],
      serverTools: [webSearchDef],
      ctx: { repositoryId, userId: user.id, githubAccessToken: acct?.access_token ?? undefined },
      priorMessages,
      opts: { maxIterations: 10, totalTimeoutMs: 90_000, signal: abortController.signal },
    });

    try {
      let next = await gen.next();
      while (!next.done) {
        const event = next.value;
        await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
        next = await gen.next();
      }

      const { trace, usage, answer } = next.value;
      const latencyMs = Date.now() - startTs;

      const newConvId = await saveStreamedTurn({
        conversationId, repositoryId, userId: user.id,
        question, answer, trace, usage, latencyMs,
      });

      await stream.writeSSE({
        event: 'done',
        data: JSON.stringify({ type: 'done', usage, conversationId: newConvId }),
      });
    } catch (err) {
      await stream.writeSSE({
        event: 'error',
        data: JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : String(err) }),
      });
    }
  });
});
