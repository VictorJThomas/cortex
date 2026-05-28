import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { db, repositories, workspaceMembers, accounts, eq, and } from '@cortex/db';
import {
  runAgent,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef,
  saveTurn,
} from '@cortex/agent';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const agentRoute = new Hono<AuthVariables>();
agentRoute.use('*', requireAuth);

const askSchema = z.object({
  repositoryId: z.string().uuid(),
  question: z.string().min(1).max(2000),
  conversationId: z.string().uuid().optional(),
});

agentRoute.post('/ask', zValidator('json', askSchema), async (c) => {
  const user = c.get('user');
  const { repositoryId, question, conversationId } = c.req.valid('json');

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

  const start = Date.now();
  const result = await runAgent({
    question,
    tools: [searchCodebase, readFile, listDirectory, searchGithubIssues],
    serverTools: [webSearchDef],
    ctx: {
      repositoryId,
      userId: user.id,
      githubAccessToken: acct?.access_token ?? undefined,
    },
    opts: { maxIterations: 10, totalTimeoutMs: 90_000 },
  });
  const latencyMs = Date.now() - start;

  const newConvId = await saveTurn({
    conversationId,
    repositoryId,
    userId: user.id,
    question,
    result,
    latencyMs,
  });

  return c.json({
    conversationId: newConvId,
    answer: result.answer,
    trace: result.trace,
    usage: result.usage,
    latencyMs,
  });
});
