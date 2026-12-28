// What the worker logs about the embedding a job paid for. Voyage is a stubbed fetch.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EMBED_MODEL } from '@cortex/shared/voyage-models';
import { voyageCost } from '@cortex/shared/pricing';
import type { Logger } from '@cortex/shared/logger';
import { withEmbeddingUsage } from './embedding';

process.env.VOYAGE_API_KEY = 'test-voyage-key';

// One reply per request: tokens, no usage field, or a refusal.
function voyage(t: TestContext, replies: (number | 'silent' | 'refused')[]) {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const reply = replies.shift()!;
    if (reply === 'refused') return new Response('no', { status: 400 });
    const { input } = JSON.parse(init.body as string) as { input: string[] };
    return Response.json({
      data: input.map((_, index) => ({ index, embedding: new Array(1024).fill(1) })),
      ...(reply !== 'silent' && { usage: { total_tokens: reply } }),
    });
  });
  const logged: unknown[] = [];
  const log = { info: (fields: unknown) => { logged.push(fields); } } as unknown as Logger;
  return { log, logged };
}

const confirm = async () => {};

test('a job logs the tokens and cost of all its requests', async (t) => {
  const { log, logged } = voyage(t, [1000, 500]);
  await withEmbeddingUsage(log, async (embedder) => {
    await embedder.embed(['a'], confirm);
    await embedder.embed(['b'], confirm);
  });
  assert.deepEqual(logged, [{ tokens: 1500, costUsd: voyageCost(EMBED_MODEL, 1500) }]);
});

test('a request without a reported count makes the totals unknown', async (t) => {
  const { log, logged } = voyage(t, [1000, 'silent']);
  await withEmbeddingUsage(log, async (embedder) => {
    await embedder.embed(['a'], confirm);
    await embedder.embed(['b'], confirm);
  });
  assert.deepEqual(logged, [{ tokens: 'unknown', costUsd: 'unknown' }]);
});

test('a job that fails logs what it sent', async (t) => {
  const { log, logged } = voyage(t, ['refused']);
  await assert.rejects(withEmbeddingUsage(log, async (embedder) => { await embedder.embed(['a'], confirm); }));
  assert.deepEqual(logged, [{ tokens: 'unknown', costUsd: 'unknown' }]);
});

test('a job that sends nothing logs zero, unless it did not get to run', async (t) => {
  const { log, logged } = voyage(t, []);
  await withEmbeddingUsage(log, async () => {});
  await assert.rejects(withEmbeddingUsage(log, async () => { throw new Error('busy'); }));
  assert.deepEqual(logged, [{ tokens: 0, costUsd: 0 }]);
});
