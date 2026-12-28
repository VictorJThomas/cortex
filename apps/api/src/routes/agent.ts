import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { db, accounts, conversations, eq, and } from '@cortex/db';
import {
  runAgent,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef,
  saveTurn, DEFAULT_MODEL, emptyUsage,
} from '@cortex/agent';
import { pricingModelFor } from '@cortex/shared/pricing';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { admitTurn } from '../lib/usage';
import { findSource } from '../lib/source';

export const agentRoute = new Hono<AuthVariables>();
agentRoute.use('*', requireAuth);

const askSchema = z.object({
  repositoryId: z.string().uuid(),
  question: z.string().min(1).max(2000),
  conversationId: z.string().uuid().optional(),
});

// Same bucket as /chat/stream: both spend on the same models.
const askLimit = rateLimit({ name: 'chat', windowSeconds: 60, maxRequests: 20 });

agentRoute.post('/ask', askLimit, zValidator('json', askSchema), async (c) => {
  const user = c.get('user');
  const { repositoryId: requestedId, question, conversationId } = c.req.valid('json');

  const source = await findSource(user.id, requestedId);
  if (!source) return c.json({ error: 'Repository not found' }, 404);
  const repositoryId = source.repo.id;

  // Continuing an existing conversation: it must be the caller's own, in this repo.
  if (conversationId) {
    const [owned] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(
        eq(conversations.id, conversationId),
        eq(conversations.userId, user.id),
        eq(conversations.repositoryId, repositoryId),
      ))
      .limit(1);
    if (!owned) return c.json({ error: 'Conversation not found' }, 404);
  }

  const workspaceId = source.repo.workspaceId;
  const [acct] = await db.select().from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'github')))
    .limit(1);

  const budget = await admitTurn(workspaceId, pricingModelFor(DEFAULT_MODEL));
  if (!budget.ok) return c.json(budget.body, budget.status);

  const start = Date.now();
  const usage = emptyUsage();
  let result: Awaited<ReturnType<typeof runAgent>>;
  try {
    result = await runAgent({
      question,
      tools: [searchCodebase, readFile, listDirectory, searchGithubIssues],
      serverTools: [webSearchDef],
      ctx: {
        scope: source.scope,
        repositoryId,
        userId: user.id,
        githubAccessToken: acct?.access_token ?? undefined,
      },
      opts: { maxIterations: 10, totalTimeoutMs: 90_000 },
      usage,
    });
  } finally {
    // Also when the run fails, and before saving: neither loses what was used.
    await budget.settle(usage)
      .catch((err: unknown) => c.get('log').error({ workspaceId, err: String(err) }, 'usage not recorded'));
  }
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
