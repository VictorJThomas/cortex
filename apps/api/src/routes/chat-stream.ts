import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  db, repositories, workspaceMembers, accounts, conversations, messages, eq, and,
} from '@cortex/db';
import {
  streamAgent, streamAgentOpenAI, startTurn, finalizeTurn, loadConversation,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef,
} from '@cortex/agent';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { checkDailyCap, recordUsage } from '../lib/usage';
import {
  publishEvent, finishStream, streamExists, readTurn,
  requestCancel, isCancelRequested, subscribeCancel,
} from '../lib/turn-stream';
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

  // Load prior history BEFORE inserting this turn's rows (so they're excluded).
  const priorMessages = conversationId ? await loadConversation(conversationId) : [];

  // Persist the conversation + a placeholder assistant row up front, so the turn
  // survives a refresh/disconnect. The assistant message id is the turn id.
  const { conversationId: convId, assistantMessageId: turnId } = await startTurn({
    conversationId, repositoryId, userId: user.id, question, model,
  });

  c.header('X-Accel-Buffering', 'no');
  c.header('Cache-Control', 'no-cache, no-transform');

  const log = c.get('log');

  // ── Producer: runs the agent detached from the HTTP request ────────────────
  // Client disconnect does NOT abort this — it writes every event to Redis and
  // finalizes the DB row regardless, so a reconnecting tab can replay + resume.
  async function runTurn() {
    const startTs = Date.now();
    const genAbort = new AbortController(); // NOT tied to client; aborted only by an explicit cancel
    let cancelled = false;
    // The turn id + conversation id must be the first thing a reader sees so a
    // resuming client learns the conversation it landed in.
    await publishEvent(turnId, { type: 'conversation', conversationId: convId, turnId });

    // Cross-instance cancel: a /cancel request (possibly on another instance)
    // publishes; we abort the generation. Also check the key once in case the
    // cancel landed before we subscribed.
    const unsubscribe = subscribeCancel(turnId, () => { cancelled = true; genAbort.abort(); });
    if (await isCancelRequested(turnId)) { cancelled = true; genAbort.abort(); }

    const tools = [searchCodebase, readFile, listDirectory, searchGithubIssues];
    const ctx = { repositoryId: repositoryId!, userId: user.id, githubAccessToken: acct?.access_token ?? undefined };
    const opts = { model, maxIterations: 10, totalTimeoutMs: 90_000, signal: genAbort.signal };

    const gen = provider === 'deepseek'
      ? streamAgentOpenAI({ question: question!, tools, ctx, priorMessages, opts })
      : streamAgent({ question: question!, tools, serverTools: [webSearchDef], ctx, priorMessages, opts });

    let answer = ''; // accumulate so a mid-stream error still persists partial text
    try {
      let next = await gen.next();
      while (!next.done) {
        const event = next.value;
        if (event.type === 'text_delta') answer += event.text;
        await publishEvent(turnId, event as unknown as Record<string, unknown> & { type: string });
        next = await gen.next();
      }

      const { trace, usage, answer: finalAnswer } = next.value;
      const latencyMs = Date.now() - startTs;

      await finalizeTurn({ assistantMessageId: turnId, answer: finalAnswer, trace, usage, latencyMs, model, status: 'complete' });
      const cost = computeCost(usage.totalInputTokens, usage.cacheReadTokens, usage.totalOutputTokens, model);
      await recordUsage(workspaceId, cost);

      await publishEvent(turnId, { type: 'done', usage, latencyMs, model, conversationId: convId });
      log.info(
        {
          repositoryId, conversationId: convId, turnId,
          iterations: usage.iterations,
          toolCalls: Array.isArray(trace) ? trace.filter((e: any) => e?.type === 'tool_call').length : undefined,
          duration: latencyMs, tokensIn: usage.totalInputTokens, tokensOut: usage.totalOutputTokens,
        },
        'chat stream completed',
      );
    } catch (err) {
      const latencyMs = Date.now() - startTs;
      if (cancelled) {
        // User-initiated stop — keep whatever was generated as a complete turn.
        log.info({ repositoryId, turnId }, 'chat stream cancelled');
        await finalizeTurn({
          assistantMessageId: turnId, answer, trace: [], usage: emptyUsage(), latencyMs, model, status: 'complete',
        }).catch(() => {});
        // 'done' without usage → client just stops streaming (no misleading $0 footer).
        await publishEvent(turnId, { type: 'done', latencyMs, model, conversationId: convId }).catch(() => {});
      } else {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ repositoryId, turnId, err: message }, 'chat stream failed');
        await finalizeTurn({
          assistantMessageId: turnId, answer, trace: [], usage: emptyUsage(), latencyMs, model, status: 'error',
        }).catch(() => {});
        await publishEvent(turnId, { type: 'error', message }).catch(() => {});
      }
    } finally {
      unsubscribe();
      await finishStream(turnId).catch(() => {});
    }
  }

  // Fire the producer (floating — survives client disconnect) and never let it
  // surface as an unhandled rejection.
  void runTurn().catch((err) => log.error({ turnId, err: String(err) }, 'runTurn crashed'));

  // ── Consumer: this request just tails the turn's stream and forwards to the
  // client. If the client disconnects, we stop tailing; the producer carries on.
  return streamSSE(c, async (stream) => {
    const tailAbort = new AbortController();
    stream.onAbort(() => tailAbort.abort());
    log.info({ repositoryId, conversationId: convId, turnId, provider }, 'chat stream open');
    await readTurn({
      turnId,
      signal: tailAbort.signal,
      onEvent: (ev) => stream.writeSSE({ event: String(ev.type), data: JSON.stringify(ev) }),
    });
  });
});

// ── Resume: reconnect to an in-flight (or just-finished) turn ────────────────
chatStream.get('/resume', async (c) => {
  const user = c.get('user');
  const turnId = c.req.query('turnId');
  if (!turnId) return c.json({ error: 'turnId required' }, 400);

  const [row] = await db
    .select({ id: messages.id, status: messages.status, conversationId: messages.conversationId, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.id, turnId), eq(conversations.userId, user.id)))
    .limit(1);
  if (!row) return c.json({ error: 'Turn not found' }, 404);

  // Already finished — nothing to stream; the client renders DB history instead.
  if (row.status !== 'streaming') return c.body(null, 204);

  const log = c.get('log');

  // Streaming row but no live stream in Redis → producer crashed or its stream
  // expired. Mark the turn errored so it stops being treated as in-flight.
  if (!(await streamExists(turnId))) {
    await finalizeTurn({
      assistantMessageId: turnId, answer: '', trace: [], usage: emptyUsage(),
      latencyMs: 0, status: 'error',
    }).catch(() => {});
    c.header('Cache-Control', 'no-cache, no-transform');
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: 'error', data: JSON.stringify({ type: 'error', message: 'This response was interrupted.' }) });
    });
  }

  c.header('X-Accel-Buffering', 'no');
  c.header('Cache-Control', 'no-cache, no-transform');
  return streamSSE(c, async (stream) => {
    const tailAbort = new AbortController();
    stream.onAbort(() => tailAbort.abort());
    log.info({ turnId, conversationId: row.conversationId }, 'chat stream resume');
    await readTurn({
      turnId,
      signal: tailAbort.signal,
      onEvent: (ev) => stream.writeSSE({ event: String(ev.type), data: JSON.stringify(ev) }),
    });
  });
});

// ── Cancel: stop an in-flight turn (the producer may be on another instance) ─
chatStream.post('/cancel', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const turnId = (body as { turnId?: string }).turnId;
  if (!turnId) return c.json({ error: 'turnId required' }, 400);

  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(eq(messages.id, turnId), eq(conversations.userId, user.id)))
    .limit(1);
  if (!row) return c.json({ error: 'Turn not found' }, 404);

  await requestCancel(turnId);
  return c.json({ ok: true });
});

function emptyUsage() {
  return { totalInputTokens: 0, totalOutputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 0 };
}
