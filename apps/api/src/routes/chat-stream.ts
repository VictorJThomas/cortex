import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  db, accounts, conversations, messages, eq, and,
} from '@cortex/db';
import {
  streamAgent, streamAgentOpenAI, startTurn, finalizeTurn, loadConversation,
  searchCodebase, readFile, listDirectory, searchGithubIssues, webSearchDef, emptyUsage,
} from '@cortex/agent';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { isUuid } from '../lib/ids';
import { findSource } from '../lib/source';
import { rateLimit } from '../middleware/rate-limit';
import { admitTurn } from '../lib/usage';
import {
  publishEvent, finishStream, streamExists, readTurn,
  requestCancel, isCancelRequested, subscribeCancel,
} from '../lib/turn-stream';
import { PROVIDER_MODEL, type Provider } from '@cortex/shared/pricing';

export const chatStream = new Hono<AuthVariables>();
chatStream.use('*', requireAuth);
const chatLimit = rateLimit({ name: 'chat', windowSeconds: 60, maxRequests: 20 });
// Stopping saves money, so asking often must never block it.
const cancelLimit = rateLimit({ name: 'chat-cancel', windowSeconds: 60, maxRequests: 120 });
chatStream.use('*', (c, next) => (c.req.path.endsWith('/cancel') ? cancelLimit : chatLimit)(c, next));
// A proxy that compresses the stream holds it back until the answer ends. streamSSE
// sets its own Cache-Control, so this has to run after the handler.
chatStream.use('*', async (c, next) => {
  await next();
  if (c.res.headers.get('content-type') === 'text/event-stream') {
    c.res.headers.set('Cache-Control', 'no-cache, no-transform');
  }
});

chatStream.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { repositoryId: requestedId, question, conversationId, provider: rawProvider } = (body ?? {}) as {
    repositoryId?: string; question?: string; conversationId?: string; provider?: string;
  };
  if (!requestedId || !question || typeof question !== 'string') {
    return c.json({ error: 'repositoryId and question are required' }, 400);
  }
  if (!isUuid(requestedId)) return c.json({ error: 'Repository not found' }, 404);
  if (conversationId && !isUuid(conversationId)) return c.json({ error: 'Conversation not found' }, 404);
  // Client picks the provider per message; default to Anthropic.
  const provider: Provider = rawProvider === 'deepseek' ? 'deepseek' : 'anthropic';
  const model = PROVIDER_MODEL[provider];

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

  // Use the repo's own workspace for cost accounting (more correct than the
  // ambient active workspace).
  const workspaceId = source.repo.workspaceId;
  const [acct] = await db.select().from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'github')))
    .limit(1);

  // Load prior history BEFORE inserting this turn's rows (so they're excluded).
  const priorMessages = conversationId ? await loadConversation(conversationId) : [];

  // Last before the turn starts: from here on, every way out has to settle.
  const budget = await admitTurn(workspaceId, model);
  if (!budget.ok) return c.json(budget.body, budget.status);
  // The loop adds to this as requests finish or fail, so it holds what was used even after a throw.
  const usage = emptyUsage();

  // Persist the conversation + a placeholder assistant row up front, so the turn
  // survives a refresh/disconnect. The assistant message id is the turn id.
  const { conversationId: convId, assistantMessageId: turnId } = await startTurn({
    conversationId, repositoryId, userId: user.id, question, model,
  }).catch(async (err: unknown) => {
    await budget.settle(usage)
      .catch((settleErr: unknown) => c.get('log').error({ workspaceId, err: String(settleErr) }, 'usage not recorded'));
    throw err;
  });

  c.header('X-Accel-Buffering', 'no');

  const log = c.get('log');
  const { scope } = source;
  // Once per turn, before it is saved.
  const countUsage = () => budget.settle(usage)
    .catch((err: unknown) => log.error({ turnId, err: String(err) }, 'usage not recorded'));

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
    const ctx = { scope, repositoryId, userId: user.id, githubAccessToken: acct?.access_token ?? undefined };
    const opts = { model, maxIterations: 10, totalTimeoutMs: 90_000, signal: genAbort.signal };

    const gen = provider === 'deepseek'
      ? streamAgentOpenAI({ question: question!, tools, ctx, priorMessages, opts, usage })
      : streamAgent({ question: question!, tools, serverTools: [webSearchDef], ctx, priorMessages, opts, usage });
    let answer = ''; // accumulate so a mid-stream error still persists partial text
    try {
      let next = await gen.next();
      while (!next.done) {
        const event = next.value;
        if (event.type === 'text_delta') answer += event.text;
        // A limit the agent reports is not the end of the turn: 'done' still follows.
        const more = event.type === 'error';
        await publishEvent(turnId, { ...event, ...(more && { more }) });
        next = await gen.next();
      }

      const { trace, answer: finalAnswer } = next.value;
      const latencyMs = Date.now() - startTs;

      await countUsage();
      // A turn that ran out of turns or time has no final answer: keep what was streamed.
      await finalizeTurn({ assistantMessageId: turnId, answer: finalAnswer || answer, trace, usage, latencyMs, model, status: 'complete' });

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
      // When storing an event failed, the generator is still paused with a request open. Closing it
      // runs its cleanup, which ends the request and counts it. A failure to close has nothing to
      // add: the turn has already failed with `err`.
      await gen.return(undefined as never).catch(() => {});
      await countUsage();
      if (cancelled) {
        // User-initiated stop — keep whatever was generated as a complete turn.
        log.info({ repositoryId, turnId }, 'chat stream cancelled');
        await finalizeTurn({
          assistantMessageId: turnId, answer, trace: [], usage, latencyMs, model, status: 'complete',
        }).catch(() => {});
        // 'done' without usage → client just stops streaming (no misleading $0 footer).
        await publishEvent(turnId, { type: 'done', latencyMs, model, conversationId: convId }).catch(() => {});
      } else {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ repositoryId, turnId, err: message }, 'chat stream failed');
        await finalizeTurn({
          assistantMessageId: turnId, answer, trace: [], usage, latencyMs, model, status: 'error',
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
  // The last step also covers a turn that failed before the agent started.
  void runTurn()
    .catch((err) => log.error({ turnId, err: String(err) }, 'runTurn crashed'))
    .finally(countUsage);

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
  if (!isUuid(turnId)) return c.json({ error: 'Turn not found' }, 404);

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
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: 'error', data: JSON.stringify({ type: 'error', message: 'This response was interrupted.' }) });
    });
  }

  c.header('X-Accel-Buffering', 'no');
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
  const turnId = (body as { turnId?: string } | null)?.turnId;
  if (!turnId) return c.json({ error: 'turnId required' }, 400);
  if (!isUuid(turnId)) return c.json({ error: 'Turn not found' }, 404);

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
