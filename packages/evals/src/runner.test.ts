import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import { EMBED_MODEL } from '@cortex/shared/voyage-models';

let client: typeof import('@cortex/db');
let runner: typeof import('./runner');
let stub: Server;
let llmCalls = 0;
// When set, the model searches once before it answers.
let searches = false;
let repositoryId: string;
let workspaceId: string;
const realFetch = globalThis.fetch;

const config = { name: 'agent', retrievalMode: 'fts' as const, topK: 10, agentModel: 'test', maxIterations: 1, judgeEnabled: false };

before(async () => {
  // A local stand-in for the model API, so that nothing here can reach a paid service.
  stub = createServer((req, res) => {
    llmCalls++;
    let body = '';
    req.on('data', (part) => { body += part; });
    req.on('end', () => {
      const search = searches && !body.includes('tool_result');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model: 'test',
        content: [search
          ? { type: 'tool_use', id: 'tu_1', name: 'search_codebase', input: { query: 'walrus' } }
          : { type: 'text', text: 'stub answer' }],
        stop_reason: search ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = 'test';
  process.env.VOYAGE_API_KEY = 'test';
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  client = await import('@cortex/db');
  runner = await import('./runner');

  const { db, users, workspaces, repositories } = client;
  const [user] = await db.insert(users).values({ email: 'runner@test.local' }).returning();
  const [ws] = await db.insert(workspaces).values({ ownerId: user.id, name: 'runner', slug: 'runner' }).returning();
  const [repo] = await db.insert(repositories).values({ workspaceId: ws.id, name: 'r', kind: 'local', embedEnabled: false }).returning();
  repositoryId = repo.id;
  workspaceId = ws.id;
});

after(async () => {
  stub.close();
  stub.closeAllConnections();
  await client.db.$client.end();
});

async function dataset(goldenAnchors: unknown, sourceId = repositoryId) {
  const { db, evalDatasets, evalExamples } = client;
  const [row] = await db.insert(evalDatasets).values({ repositoryId: sourceId, name: 'd' }).returning();
  await db.insert(evalExamples).values({ datasetId: row.id, question: 'q', goldenAnchors });
  return row.id;
}

test('a retrieval run or a run without a kind cannot be resumed', async () => {
  const datasetId = await dataset(null);
  const { db, evalRuns } = client;
  const runs = await db.insert(evalRuns).values([
    { datasetId, name: 'retrieval', config: { kind: 'retrieval' } },
    { datasetId, name: 'old', config: {} },
  ]).returning();
  const calls = llmCalls;
  await assert.rejects(runner.runFullEval(datasetId, config, 1, runs[0].id), /cannot be resumed.*retrieval run/);
  await assert.rejects(runner.runFullEval(datasetId, config, 1, runs[1].id), /cannot be resumed.*older scoring/);
  assert.equal(llmCalls, calls);
});

test('gold is resolved before the model is called', async () => {
  const datasetId = await dataset([{ path: 'a.ts' }]);
  const calls = llmCalls;
  await assert.rejects(runner.runFullEval(datasetId, config, 1), /No results/);
  assert.equal(llmCalls, calls);
});

test('an agent run summary counts unscored questions and unresolved anchors', async () => {
  const datasetId = await dataset([{ path: 'a.ts', quote: 'not there' }]);
  const runId = await runner.runFullEval(datasetId, config, 1);
  const [run] = await client.db.select().from(client.evalRuns).where(client.eq(client.evalRuns.id, runId));
  const summary = run.summary as { unscored: number; unresolved_anchors: number };
  assert.equal(summary.unscored, 1);
  assert.equal(summary.unresolved_anchors, 1);

  // Its own kind can be resumed.
  assert.equal(await runner.runFullEval(datasetId, config, 1, runId), runId);
});

test('an agent run stored with other models, or none, cannot be resumed', async () => {
  const datasetId = await dataset(null);
  const { db, evalRuns } = client;
  const current = { kind: 'agent', embedModel: EMBED_MODEL, rerankModel: 'rerank-3' };
  const runs = await db.insert(evalRuns).values([
    { kind: 'agent' },
    { ...current, embedModel: 'voyage-code-3' },
    { ...current, rerankModel: 'rerank-2' },
  ].map((stored) => ({ datasetId, name: 'earlier', config: stored }))).returning();
  const calls = llmCalls;
  for (const run of runs) {
    await assert.rejects(runner.runFullEval(datasetId, config, 1, run.id), /cannot be resumed.*models.*Start a new run/);
  }
  assert.equal(llmCalls, calls);
});

const resultsOf = async (datasetId: string) => {
  const { db, evalRuns, evalResults, eq } = client;
  return db.select({ id: evalResults.id }).from(evalResults)
    .innerJoin(evalRuns, eq(evalResults.runId, evalRuns.id)).where(eq(evalRuns.datasetId, datasetId));
};

test('an example whose search was degraded is not stored, so that a resume retries it', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }));
  searches = true;
  t.after(() => { searches = false; });
  const warn = t.mock.method(console, 'warn', () => {});
  const datasetId = await dataset(null);
  await assert.rejects(runner.runFullEval(datasetId, config, 1), /No results/);
  assert.match(warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n'), /degraded.*embeddings are disabled/);
  assert.deepEqual(await resultsOf(datasetId), []);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('an agent run waits out a rate limit that a person at a search box would not', async (t) => {
  const { db, repositories, chunks } = client;
  const [repo] = await db.insert(repositories)
    .values({ workspaceId, name: 'embedded', kind: 'local', embedEnabled: true }).returning();
  const vector = Array.from({ length: 1024 }, () => 1);
  await db.insert(chunks).values({
    repositoryId: repo.id, filePath: 'w.ts', fileType: 'code', startLine: 1, endLine: 1,
    content: 'walrus', contentHash: 'walrus', embedding: vector, embedModel: EMBED_MODEL,
  });
  let limited = 2;
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    if (limited-- > 0) return new Response('slow down', { status: 429 });
    const data = String(url).endsWith('/rerank')
      ? [{ index: 0, relevance_score: 1, document: 'walrus' }]
      : [{ index: 0, embedding: vector }];
    return new Response(JSON.stringify({ data }));
  });
  searches = true;
  t.after(() => { searches = false; });
  const datasetId = await dataset(null, repo.id);
  const runId = await runner.runFullEval(datasetId, config, 1);
  assert.equal((await resultsOf(datasetId)).length, 1);
  const [run] = await db.select().from(client.evalRuns).where(client.eq(client.evalRuns.id, runId));
  const stored = run.config as { embedModel?: string; rerankModel?: string };
  assert.deepEqual([stored.embedModel, stored.rerankModel], [EMBED_MODEL, 'rerank-3']);
});

const capped = { ...config, agentModel: 'claude-sonnet-4-6' };

test('the cost ceiling option takes a positive number, and only without the judge', () => {
  assert.equal(runner.parseMaxCostUsd('0.15', false), 0.15);
  for (const bad of ['', '0', '-1', 'abc', 'Infinity', '$1']) {
    assert.throws(() => runner.parseMaxCostUsd(bad, false), /positive number/, bad);
  }
  assert.throws(() => runner.parseMaxCostUsd('0.15', true), /--no-judge/);
});

test('a run with a ceiling stores it and passes it to the agent', async () => {
  const datasetId = await dataset(null);
  const calls = llmCalls;
  const runId = await runner.runFullEval(datasetId, { ...capped, maxCostUsd: 0.01 }, 1);
  assert.equal(llmCalls, calls);
  const { db, evalRuns, evalResults, eq } = client;
  const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, runId));
  assert.equal((run.config as { maxCostUsd?: number }).maxCostUsd, 0.01);
  const [result] = await db.select().from(evalResults).where(eq(evalResults.runId, runId));
  assert.match(JSON.stringify(result.trace), /Cost ceiling of \$0\.01/);
});

test('with a ceiling, an example that is not stored says what it had used', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) =>
    String(url).startsWith(process.env.ANTHROPIC_BASE_URL!) ? realFetch(url as string, init) : new Response('', { status: 401 }));
  searches = true;
  t.after(() => { searches = false; });
  const warn = t.mock.method(console, 'warn', () => {});
  const datasetId = await dataset(null);
  await assert.rejects(runner.runFullEval(datasetId, { ...capped, maxIterations: 2, maxCostUsd: 1 }, 1), /No results/);
  assert.match(warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n'), /had used about \$0\.0000/);
});
