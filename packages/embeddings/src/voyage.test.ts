// The requests of the Voyage client. fetch is replaced: nothing is sent.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { VoyageClient, estimateTokens, packBatches } from './voyage';

function record(tc: TestContext, tokens = 1) {
  const bodies: Record<string, unknown>[] = [];
  tc.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const data = body.documents
      ? [{ index: 0, relevance_score: 1 }]
      : body.input.map((_: string, index: number) => ({ index, embedding: new Array(1024).fill(0) }));
    return new Response(JSON.stringify({ data, usage: { total_tokens: tokens } }));
  });
  return bodies;
}

test('embeds with voyage-code-4 and reranks with rerank-3', async (tc) => {
  const bodies = record(tc);
  const client = new VoyageClient('fake-key');

  await client.embed(['text'], 'query');
  await client.rerank('query', ['text'], 1);

  assert.deepEqual(bodies.map((b) => b.model), ['voyage-code-4', 'rerank-3']);
});

test('a batch of the largest chunks is split by tokens before it reaches the count limit', () => {
  // A chunk holds at most 4000 characters; the header adds its path and symbol.
  const batches = packBatches(Array.from({ length: 128 }, () => 'x'.repeat(5000)));

  assert.deepEqual(batches.map((b) => b.length), [59, 59, 10]);
  assert.ok(batches.every((b) => b.reduce((n, text) => n + estimateTokens(text), 0) <= 100_000));
});

test('the check is asked before every attempt, and a refusal sends nothing more', async (tc) => {
  const bodies: unknown[] = [];
  tc.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(init.body);
    return new Response('slow down', { status: 429 });
  });
  const refusal = new Error('consent withdrawn');
  let asked = 0;

  await assert.rejects(
    new VoyageClient('fake-key').embed(['text'], 'document', {
      beforeRequest: async () => { if (++asked > 1) throw refusal; },
    }),
    (err) => err === refusal,
  );

  assert.deepEqual([asked, bodies.length], [2, 1]);
});

test('each half of a batch rejected for its tokens is checked before it is sent', async (tc) => {
  const sizes: number[] = [];
  tc.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    sizes.push(input.length);
    return new Response('max allowed tokens per submitted batch', { status: 400 });
  });
  let asked = 0;

  await assert.rejects(new VoyageClient('fake-key').embed(['a', 'b'], 'document', {
    beforeRequest: async () => { if (++asked > 1) throw new Error('consent withdrawn'); },
  }), /consent withdrawn/);

  assert.deepEqual([asked, sizes], [3, [2]]);
});

test('reports the tokens Voyage counted, per model', async (tc) => {
  record(tc, 42);
  const used: unknown[] = [];
  const onUsage = (usage: unknown) => { used.push(usage); };
  const client = new VoyageClient('fake-key');

  await client.embed(['text'], 'query', { onUsage });
  await client.rerank('query', ['text'], 1, { onUsage });

  assert.deepEqual(used, [
    { model: 'voyage-code-4', tokens: 42, input: ['text'] }, { model: 'rerank-3', tokens: 42, input: ['text'] },
  ]);
});

test('reports every request that was sent, without tokens when they are not known', async (tc) => {
  const replies = [
    new Response('slow down', { status: 429 }),
    new Response(JSON.stringify({ data: [{ index: 0, embedding: new Array(1024).fill(0) }], usage: { total_tokens: 7 } })),
    new Response(JSON.stringify({ data: [{ index: 0, relevance_score: 1 }] })),
  ];
  tc.mock.method(globalThis, 'fetch', async () => replies.shift()!);
  const used: [string, number | null][] = [];
  const onUsage = ({ model, tokens }: { model: string; tokens: number | null }) => { used.push([model, tokens]); };
  const client = new VoyageClient('fake-key');

  await client.embed(['text'], 'query', { onUsage });
  await client.rerank('query', ['text'], 1, { onUsage });

  assert.deepEqual(used, [['voyage-code-4', null], ['voyage-code-4', 7], ['rerank-3', null]]);
});

test('a rerank is checked before every attempt too', async (tc) => {
  let sends = 0;
  tc.mock.method(globalThis, 'fetch', async () => {
    sends++;
    return new Response('slow down', { status: 429 });
  });
  let asked = 0;

  await assert.rejects(
    new VoyageClient('fake-key').rerank('query', ['text'], 1, {
      beforeRequest: async () => { if (++asked > 1) throw new Error('excluded now'); },
    }),
    /excluded now/,
  );

  assert.deepEqual([asked, sends], [2, 1]);
});

test('a failed request does not repeat what the provider answered', async (tc) => {
  tc.mock.method(globalThis, 'fetch', async () => new Response('SECRET project text', { status: 400 }));
  const client = new VoyageClient('key', { retries: 0 });
  for (const call of [client.embed(['a']), client.rerank('q', ['a'], 1)]) {
    await assert.rejects(call, (err: Error) => /Voyage (embed|rerank) 400/.test(err.message) && !err.message.includes('SECRET'));
  }
});

test('an unreadable reply is not quoted either', async (tc) => {
  tc.mock.method(globalThis, 'fetch', async () => new Response('SECRET project text', { status: 200 }));
  await assert.rejects(new VoyageClient('key', { retries: 0 }).embed(['a']),
    (err: Error) => !err.message.includes('SECRET') && /unreadable/.test(err.message));
});

test('a failure says what to do about it, in words of its own', async (tc) => {
  for (const [status, hint] of [[401, /VOYAGE_API_KEY/], [402, /billing/], [429, /rate limit/]] as const) {
    tc.mock.method(globalThis, 'fetch', async () => new Response('SECRET project text', { status }));
    await assert.rejects(new VoyageClient('key', { retries: 0 }).embed(['a']), (err: Error) =>
      err.message.startsWith(`Voyage embed ${status}: `) && hint.test(err.message) && !err.message.includes('SECRET'));
  }
});
