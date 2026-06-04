import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db, repositories, workspaceMembers, accounts, eq, and } from '@cortex/db';
import {
  streamAgent, streamAgentOpenAI, saveStreamedTurn, loadConversation,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef,
} from '@cortex/agent';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { checkDailyCap, recordUsage } from '../lib/usage';
import { computeCost, PROVIDER_MODEL, type Provider } from '@cortex/shared/pricing';

export const chatStream = new Hono<AuthVariables>();
chatStream.use('*', requireAuth);
chatStream.use('*', rateLimit({ name: 'chat', windowSeconds: 60, maxRequests: 20 }));

chatStream.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { repositoryId, question, conversationId, provider: rawProvider } = body as {
    repositoryId?: string; question?: string; conversationId?: string; provider?: string;
  };
  if (!repositoryId || !question) {
    return c.json({ error: 'repositoryId and question are required' }, 400);
  }
  // Client picks the provider per message; default to Anthropic.
  const provider: Provider = rawProvider === 'deepseek' ? 'deepseek' : 'anthropic';
  const model = PROVIDER_MODEL[provider];

  const [authorized] = await db
    .select({ repo: repositories })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, repositoryId), eq(workspaceMembers.userId, user.id)))
    .limit(1);
  if (!authorized) return c.json({ error: 'Repository not found' }, 404);

  // Use the repo's own workspace for cost accounting (more correct than the
  // ambient active workspace).
  const workspaceId = authorized.repo.workspaceId;
  const cap = await checkDailyCap(workspaceId);
  if (!cap.ok) {
    return c.json({ error: `Daily cap reached ($${cap.spent.toFixed(2)} / $${cap.cap})` }, 402);
  }

  const [acct] = await db.select().from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'github')))
    .limit(1);

  const priorMessages = conversationId ? await loadConversation(conversationId) : [];

  c.header('X-Accel-Buffering', 'no');
  c.header('Cache-Control', 'no-cache, no-transform');

  const log = c.get('log');

  return streamSSE(c, async (stream) => {
    const startTs = Date.now();
    const abortController = new AbortController();
    let aborted = false;
    stream.onAbort(() => { aborted = true; abortController.abort(); });
    log.info({ repositoryId, conversationId, provider }, 'chat stream open');

    const tools = [searchCodebase, readFile, listDirectory, searchGithubIssues];
    const ctx = { repositoryId, userId: user.id, githubAccessToken: acct?.access_token ?? undefined };
    const opts = { model, maxIterations: 10, totalTimeoutMs: 90_000, signal: abortController.signal };

    // DeepSeek (OpenAI-compatible) has no Anthropic server tools (web search).
    const gen = provider === 'deepseek'
      ? streamAgentOpenAI({ question, tools, ctx, priorMessages, opts })
      : streamAgent({ question, tools, serverTools: [webSearchDef], ctx, priorMessages, opts });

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
        question, answer, trace, usage, latencyMs, model,
      });

      const cost = computeCost(usage.totalInputTokens, usage.cacheReadTokens, usage.totalOutputTokens, model);
      await recordUsage(workspaceId, cost);

      await stream.writeSSE({
        event: 'done',
        data: JSON.stringify({ type: 'done', usage, latencyMs, model, conversationId: newConvId }),
      });

      // Log a SUMMARY only — never the full trace (can be 50KB+).
      log.info(
        {
          repositoryId,
          conversationId: newConvId,
          iterations: usage.iterations,
          toolCalls: Array.isArray(trace) ? trace.filter((e: any) => e?.type === 'tool_call').length : undefined,
          duration: latencyMs,
          tokensIn: usage.totalInputTokens,
          tokensOut: usage.totalOutputTokens,
        },
        'chat stream completed',
      );
    } catch (err) {
      log.error(
        { repositoryId, aborted, err: err instanceof Error ? err.message : String(err) },
        'chat stream failed',
      );
      await stream.writeSSE({
        event: 'error',
        data: JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : String(err) }),
      });
    }
  });
});
