import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOwner, startTestApp, type TestApp } from './setup';

let t: TestApp;
// The OpenAI-compatible address is read when the agent is imported, so its stand-in starts first.
let openAiModel: RequestListener = (_req, res) => { res.writeHead(500).end(); };
const openAi = createServer((req, res) => openAiModel(req, res));
before(async () => {
  await new Promise<void>((done) => openAi.listen(0, '127.0.0.1', done));
  t = await startTestApp({ openAiUrl: `http://127.0.0.1:${(openAi.address() as AddressInfo).port}` });
});
after(async () => {
  openAi.closeAllConnections();
  openAi.close();
  await t.close();
});

const post = (cookie: string, path: string, body: unknown) =>
  t.app.request(path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function streamingTurn(owner: Awaited<ReturnType<typeof createOwner>>) {
  const [turn] = await t.db.insert(t.schema.messages)
    .values({ conversationId: owner.conversationId, role: 'assistant', content: '', status: 'streaming' })
    .returning();
  return turn.id;
}

test('asking often never blocks stopping, and stopping has a limit of its own', async () => {
  const owner = await createOwner(t, 'cancel-limit');
  const turnId = await streamingTurn(owner);
  // Spends the whole chat allowance.
  let asked = 200;
  for (let i = 0; i < 25 && asked !== 429; i++) asked = (await post(owner.cookie, '/chat/stream', {})).status;
  assert.equal(asked, 429);

  const cancel = () => post(owner.cookie, '/chat/stream/cancel', { turnId });
  const first = await cancel();
  assert.equal(first.status, 200);
  assert.ok(Number(first.headers.get('x-ratelimit-limit')) > 20);

  let status = 200;
  for (let i = 0; i < 200 && status !== 429; i++) status = (await cancel()).status;
  assert.equal(status, 429);
});

test('cancel still needs a signed-in caller', async () => {
  assert.equal((await post('', '/chat/stream/cancel', {})).status, 401);
});

test('an answer that reaches the turn limit keeps the text it streamed', async () => {
  const owner = await createOwner(t, 'turn-limit');
  // A model that says something and then asks for a tool, every time.
  const llm = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Looking. ' } });
      send('content_block_stop', { index: 0 });
      send('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'no_such_tool', input: {} } });
      send('content_block_stop', { index: 1 });
      send('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } });
      send('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>((done) => llm.listen(0, '127.0.0.1', done));
  const previous = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
  try {
    const res = await post(owner.cookie, '/chat/stream', { repositoryId: owner.repoId, question: 'q' });
    assert.equal(res.status, 200);
    const turnId = /"turnId":"([^"]+)"/.exec(await res.text())![1];
    const [saved] = await t.db.select().from(t.schema.messages).where(t.schema.eq(t.schema.messages.id, turnId));
    assert.equal(saved.content, 'Looking. '.repeat(10));
    assert.equal((saved.trace as { type: string }[]).some((e) => e.type === 'final_answer'), false);
  } finally {
    process.env.ANTHROPIC_BASE_URL = previous;
    llm.closeAllConnections();
    llm.close();
  }
});

// The model rejects a message that is empty or only whitespace.
test('blank and unfinished turns never make the next question invalid', async () => {
  const { loadConversation } = await import('@cortex/agent');
  const owner = await createOwner(t, 'history');
  await t.db.insert(t.schema.messages).values([
    { conversationId: owner.conversationId, role: 'assistant', content: '' },
    { conversationId: owner.conversationId, role: 'assistant', content: '\n\n' },
    { conversationId: owner.conversationId, role: 'assistant', content: 'partial' },
  ]);
  const history = await loadConversation(owner.conversationId);
  assert.ok(history.every((m) => (m.content as string).trim().length > 0));
  assert.ok(history.some((m) => m.content === 'partial'));
});

/** Points the Claude client at a local handler for the duration of `run`. */
async function withModel(handler: RequestListener, run: () => Promise<void>) {
  const llm = createServer(handler);
  await new Promise<void>((done) => llm.listen(0, '127.0.0.1', done));
  const previous = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
  try {
    await run();
  } finally {
    process.env.ANTHROPIC_BASE_URL = previous;
    llm.closeAllConnections();
    llm.close();
  }
}

function openStream(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'x'.repeat(30) } });
  return send;
}

const spent = async (workspaceId: string) => {
  const rows = await t.db.select().from(t.schema.workspaceUsage).where(t.schema.eq(t.schema.workspaceUsage.workspaceId, workspaceId));
  return { cost: rows[0]?.costUsd ?? 0, requests: rows[0]?.requestCount ?? 0 };
};

const savedTurn = async (turnId: string) =>
  (await t.db.select().from(t.schema.messages).where(t.schema.eq(t.schema.messages.id, turnId)))[0];

test('a cancelled turn counts what it used, once, and stays cancelled for the page', async () => {
  const owner = await createOwner(t, 'cancel-usage');
  await withModel((req, res) => {
    req.resume();
    const send = openStream(res);
    const more = setInterval(() => send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'y' } }), 30);
    res.on('close', () => clearInterval(more));
  }, async () => {
    const res = await post(owner.cookie, '/chat/stream', { repositoryId: owner.repoId, question: 'q' });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    let cancelled = false;
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      seen += decoder.decode(part.value);
      const turnId = /"turnId":"([^"]+)"/.exec(seen)?.[1];
      if (!cancelled && turnId && seen.includes('text_delta')) {
        cancelled = true;
        assert.equal((await post(owner.cookie, '/chat/stream/cancel', { turnId })).status, 200);
      }
    }
    const done = JSON.parse(/data: (\{"type":"done".*)/.exec(seen)![1]);
    assert.equal(done.usage, undefined);

    const saved = await savedTurn(/"turnId":"([^"]+)"/.exec(seen)![1]);
    assert.deepEqual(saved.trace, []);
    assert.equal(saved.inputTokens, 1000);
    assert.ok(saved.outputTokens! >= 10);
    const { cost, requests } = await spent(owner.workspaceId);
    assert.equal(requests, 1);
    assert.ok(Math.abs(cost - (1000 * 3 + saved.outputTokens! * 15) / 1e6) < 1e-9);
  });
});

test('a failed turn counts what it used', async () => {
  const owner = await createOwner(t, 'failed-usage');
  await withModel((req, res) => {
    req.resume();
    const send = openStream(res);
    send('error', { error: { type: 'overloaded_error', message: 'overloaded' } });
    res.end();
  }, async () => {
    const res = await post(owner.cookie, '/chat/stream', { repositoryId: owner.repoId, question: 'q' });
    const turnId = /"turnId":"([^"]+)"/.exec(await res.text())![1];
    const saved = await savedTurn(turnId);
    assert.equal(saved.status, 'error');
    assert.equal(saved.inputTokens, 1000);
    assert.equal((await spent(owner.workspaceId)).requests, 1);
    assert.ok((await spent(owner.workspaceId)).cost >= 0.003);
  });
});

test('a failed /agent/ask counts the requests that finished', async () => {
  const owner = await createOwner(t, 'ask-usage');
  let calls = 0;
  await withModel((req, res) => {
    req.resume();
    req.on('end', () => {
      const first = calls++ === 0;
      res.writeHead(first ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(first
        ? { id: 'm', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'tool_use', id: 't1', name: 'no_such_tool', input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 100 } }
        : { type: 'error', error: { type: 'invalid_request_error', message: 'no' } }));
    });
  }, async () => {
    const res = await post(owner.cookie, '/agent/ask', { repositoryId: owner.repoId, question: 'q' });
    assert.equal(res.status, 500);
    const { cost, requests } = await spent(owner.workspaceId);
    assert.equal(requests, 1);
    assert.ok(Math.abs(cost - 0.0045) < 1e-9);
  });
});

// A limit is reported as an error and the turn then ends normally: the reader needs both.
test('an answer cut off by the length limit reaches the reader whole and is saved unfinished', async () => {
  const owner = await createOwner(t, 'length-limit');
  await withModel((req, res) => {
    req.resume();
    const send = openStream(res);
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 4096 } });
    send('message_stop', {});
    res.end();
  }, async () => {
    const body = await (await post(owner.cookie, '/chat/stream', { repositoryId: owner.repoId, question: 'q' })).text();
    assert.match(body, /"type":"error"/);
    assert.match(body, /"type":"done","usage":/);
    const saved = await savedTurn(/"turnId":"([^"]+)"/.exec(body)![1]);
    assert.equal(saved.content, 'x'.repeat(30));
    assert.equal(saved.outputTokens, 4096);
    assert.equal((saved.trace as { type: string }[]).some((e) => e.type === 'final_answer'), false);
  });
});

// The turn's own storage fails in the middle of an answer: the provider request is
// still open and has to be closed and counted.
for (const provider of ['anthropic', 'deepseek'] as const) {
  test(`${provider}: a turn whose events cannot be stored closes the request and counts it`, async () => {
    const owner = await createOwner(t, `publish-${provider}`);
    let closed: () => void;
    const providerClosed = new Promise<void>((done) => { closed = done; });
    const endless: RequestListener = (req, res) => {
      req.resume();
      let delta: () => void;
      if (provider === 'anthropic') {
        const send = openStream(res);
        delta = () => send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'y' } });
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        delta = () => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(30) }, finish_reason: null }] })}\n\n`);
        delta();
      }
      const more = setInterval(delta, 30);
      res.on('close', () => { clearInterval(more); closed(); });
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const xadd = t.redis.xadd;
    t.redis.xadd = ((...args: unknown[]) => (String(args.at(-1)).includes('text_delta')
      ? Promise.reject(new Error('store unavailable'))
      : (xadd as (...a: unknown[]) => unknown).apply(t.redis, args))) as typeof xadd;
    const previous = openAiModel;
    openAiModel = endless;
    try {
      await withModel(endless, async () => {
        const body = await (await post(owner.cookie, '/chat/stream', { repositoryId: owner.repoId, question: 'q', provider })).text();
        assert.match(body, /store unavailable/);
        await Promise.race([providerClosed, new Promise((_, reject) => setTimeout(() => reject(new Error('the provider request stayed open')), 3000).unref())]);
        assert.equal((await spent(owner.workspaceId)).requests, 1);
        const saved = await savedTurn(/"turnId":"([^"]+)"/.exec(body)![1]);
        assert.ok(saved.inputTokens! > 0 && saved.outputTokens! > 0);
      });
      // Long enough for an SDK to report an abort nobody listened to.
      await new Promise((done) => setTimeout(done, 100));
      assert.deepEqual(unhandled, []);
    } finally {
      t.redis.xadd = xadd;
      openAiModel = previous;
      process.off('unhandledRejection', onUnhandled);
    }
  });
}

test('a turn stream expires even if nothing ever finishes it', async () => {
  const { publishEvent } = await import('../src/lib/turn-stream');
  const turnId = `ttl-${Date.now()}`;
  await publishEvent(turnId, { type: 'turn_start' });
  assert.ok((await t.redis.ttl(`turn:${turnId}`)) > 0);
  await t.redis.del(`turn:${turnId}`);
});
