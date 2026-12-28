import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';

let client: typeof import('@cortex/db');
let anchorsModule: typeof import('./anchors');
let metrics: typeof import('./metrics');
let retrieval: typeof import('./run-retrieval');
let workspaceId: string;

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  process.env.VOYAGE_API_KEY = 'test'; // fts mode never calls it
  client = await import('@cortex/db');
  anchorsModule = await import('./anchors');
  metrics = await import('./metrics');
  retrieval = await import('./run-retrieval');

  const { db, users, workspaces } = client;
  const [user] = await db.insert(users).values({ email: 'evals@test.local' }).returning();
  const [ws] = await db.insert(workspaces).values({ ownerId: user.id, name: 'evals', slug: 'evals' }).returning();
  workspaceId = ws.id;
});

after(async () => {
  await client.db.$client.end();
});

const FILE = [
  'export function alpha() {',       // 1
  '  const   retries = 3;',          // 2
  '  return retries;',               // 3
  '}',                               // 4
  '',                                // 5
  'export function beta() {',        // 6
  "  return 'walrus';",              // 7
  '}',                               // 8
];

async function addSource(name: string) {
  const [repo] = await client.db.insert(client.repositories)
    .values({ workspaceId, name, kind: 'local', embedEnabled: false }).returning();
  return repo.id;
}

/** Indexes FILE as chunks covering the given 1-based line ranges; returns their ids. */
async function index(repositoryId: string, path: string, ranges: [number, number][]) {
  const { db, chunks, eq, and } = client;
  await db.delete(chunks).where(and(eq(chunks.repositoryId, repositoryId), eq(chunks.filePath, path)));
  const rows = await db.insert(chunks).values(ranges.map(([startLine, endLine]) => ({
    repositoryId, filePath: path, fileType: 'code', startLine, endLine,
    content: FILE.slice(startLine - 1, endLine).join('\n'), contentHash: `${startLine}-${endLine}`,
  }))).returning();
  return rows.map((r) => r.id);
}

test('an anchor resolves to every chunk that overlaps the quoted lines, across a chunk border', async () => {
  const repo = await addSource('border');
  const [first, second] = await index(repo, 'a.ts', [[1, 2], [3, 4], [6, 8]]);
  // Whitespace differs from the file, and the quote spans the first two chunks.
  const { resolved, unresolved } = await anchorsModule.resolveAnchors(repo, [
    { path: 'a.ts', quote: 'const retries = 3;\n\treturn retries;' },
  ]);
  assert.deepEqual(unresolved, []);
  assert.deepEqual([...resolved[0].chunkIds].sort(), [first, second].sort());
});

test('the stored document is used when there is one', async () => {
  const repo = await addSource('document');
  const ids = await index(repo, 'a.ts', [[1, 4], [6, 8]]);
  await client.db.insert(client.documents).values({
    repositoryId: repo, path: 'a.ts', fileType: 'code', content: FILE.join('\r\n'), contentHash: 'h', size: 1,
  });
  // The quote spans the blank line that no chunk holds.
  const { resolved } = await anchorsModule.resolveAnchors(repo, [{ path: 'a.ts', quote: '} export function beta()' }]);
  assert.deepEqual([...resolved[0].chunkIds].sort(), [...ids].sort());
});

test('a long line split into parts is rebuilt before matching', async () => {
  const repo = await addSource('parts');
  const rows = await client.db.insert(client.chunks).values(['const long = "abc', 'def";'].map((content, part) => ({
    repositoryId: repo, filePath: 'long.ts', fileType: 'code', startLine: 1, endLine: 1, part, content, contentHash: `${part}`,
  }))).returning();
  const { resolved } = await anchorsModule.resolveAnchors(repo, [{ path: 'long.ts', quote: '"abcdef"' }]);
  assert.deepEqual([...resolved[0].chunkIds].sort(), rows.map((r) => r.id).sort());
});

test('an unresolved anchor is named and left out of the scores', async () => {
  const repo = await addSource('unresolved');
  const [alpha] = await index(repo, 'a.ts', [[1, 4]]);
  const kept = { path: 'a.ts', quote: 'return retries;' };
  const gone = { path: 'a.ts', quote: 'return 42;' };
  const moved = { path: 'other.ts', quote: 'return retries;' };

  const gold = await anchorsModule.resolveGold(repo, { id: 'e', goldenAnchors: [kept, gone, moved], goldenChunkIds: null, goldenFiles: null });
  const scores = metrics.computeRetrievalMetrics([alpha], ['a.ts'], gold);
  assert.deepEqual(scores.unresolved_anchors, [{ ...gone, reason: 'not found' }, { ...moved, reason: 'not found' }]);
  assert.equal(scores.anchor_count, 1);
  assert.equal(metrics.readRetrievalMetrics(scores)?.recall_at_k[5], 1);

  const none = await anchorsModule.resolveGold(repo, { id: 'e', goldenAnchors: [gone], goldenChunkIds: [alpha], goldenFiles: null });
  assert.equal(metrics.readRetrievalMetrics(metrics.computeRetrievalMetrics([alpha], ['a.ts'], none)), null);
});

test('examples with only golden chunk ids score as before', async () => {
  const repo = await addSource('legacy');
  const [alpha, beta] = await index(repo, 'a.ts', [[1, 4], [6, 8]]);
  const gold = await anchorsModule.resolveGold(repo, { id: 'e', goldenAnchors: null, goldenChunkIds: [alpha, beta], goldenFiles: ['a.ts'] });
  const scores = metrics.computeRetrievalMetrics([beta], ['a.ts'], gold);
  assert.equal(scores.anchor_count, 2);
  assert.equal(metrics.readRetrievalMetrics(scores)?.recall_at_k[5], 0.5);
  assert.equal(metrics.readRetrievalMetrics(scores)?.hit_rate_at_k[5], 1);
});

test('a golden chunk id that no longer exists leaves the question unscored', async () => {
  const repo = await addSource('missing-ids');
  const [alpha] = await index(repo, 'a.ts', [[1, 4]]);
  const elsewhere = await addSource('missing-ids-other');
  const [foreign] = await index(elsewhere, 'a.ts', [[1, 4]]);
  const gone = '00000000-0000-0000-0000-000000000000';
  for (const lost of [gone, foreign]) {
    const gold = await anchorsModule.resolveGold(repo, { id: 'e', goldenAnchors: null, goldenChunkIds: [alpha, lost], goldenFiles: null });
    const scores = metrics.computeRetrievalMetrics([alpha], ['a.ts'], gold);
    assert.deepEqual(scores.missing_chunk_ids, [lost]);
    assert.equal(metrics.readRetrievalMetrics(scores), null);
  }
});

test('a quote that occurs more than once is ambiguous, not a hit on either place', async () => {
  const repo = await addSource('ambiguous');
  await client.db.insert(client.chunks).values(['function a() {\n  return retries;\n}', 'function b() {\n  return retries;\n}'].map((content, i) => ({
    repositoryId: repo, filePath: 'a.ts', fileType: 'code', startLine: i * 3 + 1, endLine: i * 3 + 3, content, contentHash: `${i}`,
  })));
  const anchor = { path: 'a.ts', quote: 'return retries;' };
  const { resolved, unresolved } = await anchorsModule.resolveAnchors(repo, [anchor]);
  assert.deepEqual(resolved, []);
  assert.deepEqual(unresolved, [{ ...anchor, reason: 'ambiguous' }]);
});

test('a quote only matches at token boundaries', async () => {
  const repo = await addSource('boundary');
  const rows = await client.db.insert(client.chunks).values(['const maxRetries = 1;', 'const retries = 2;', 'const retriesLeft = 3;'].map((content, i) => ({
    repositoryId: repo, filePath: 'a.ts', fileType: 'code', startLine: i + 1, endLine: i + 1, content, contentHash: `${i}`,
  }))).returning();
  const { resolved } = await anchorsModule.resolveAnchors(repo, [{ path: 'a.ts', quote: 'retries' }]);
  assert.deepEqual([...resolved[0].chunkIds], [rows[1].id]);
  const inside = await anchorsModule.resolveAnchors(repo, [{ path: 'a.ts', quote: 'etries' }]);
  assert.equal(inside.unresolved[0].reason, 'not found');
});

test('of the parts of one long line, only those that hold the quote are relevant', async () => {
  const repo = await addSource('part-slices');
  const parts = ['const a = 1; ', 'const walrus = 2; ', 'const c = 3;'];
  const rows = await client.db.insert(client.chunks).values(parts.map((content, part) => ({
    repositoryId: repo, filePath: 'long.ts', fileType: 'code', startLine: 1, endLine: 1, part, content, contentHash: `${part}`,
  }))).returning();
  const idOf = (part: number) => rows.find((r) => r.part === part)!.id;
  const hit = async (quote: string) => {
    const { resolved } = await anchorsModule.resolveAnchors(repo, [{ path: 'long.ts', quote }]);
    return [...resolved[0].chunkIds].sort();
  };
  assert.deepEqual(await hit('walrus = 2'), [idOf(1)]);
  assert.deepEqual(await hit('1; const walrus'), [idOf(0), idOf(1)].sort());
  // The stored document locates the slices the same way.
  await client.db.insert(client.documents).values({
    repositoryId: repo, path: 'long.ts', fileType: 'code', content: parts.join(''), contentHash: 'h', size: 1,
  });
  assert.deepEqual(await hit('const c = 3;'), [idOf(2)]);
});

test('one chunk covering two anchors finds both, with nDCG below 1', async () => {
  const repo = await addSource('two-in-one');
  const [alpha] = await index(repo, 'a.ts', [[1, 4]]);
  const gold = await anchorsModule.resolveGold(repo, {
    id: 'e', goldenChunkIds: null, goldenFiles: null,
    goldenAnchors: [{ path: 'a.ts', quote: 'const retries = 3;' }, { path: 'a.ts', quote: 'return retries;' }],
  });
  const scores = metrics.computeRetrievalMetrics([alpha], ['a.ts'], gold);
  assert.equal(scores.anchor_count, 2);
  assert.equal(scores.recall_at_k![1], 1);
  assert.equal(scores.ndcg_at_k![1], 1);
  assert.equal(scores.ndcg_at_k![10], 1 / (1 + 1 / Math.log2(3)));
});

test('a malformed anchor is rejected', async () => {
  const repo = await addSource('malformed');
  for (const goldenAnchors of [[{ path: 'a.ts' }], [{ path: 'a.ts', quote: '  ' }], { path: 'a.ts', quote: 'x' }]) {
    await assert.rejects(
      anchorsModule.resolveGold(repo, { id: 'bad', goldenAnchors, goldenChunkIds: null, goldenFiles: null }),
      /bad/,
    );
  }
});

test('re-indexing the same file does not change a score', async () => {
  const repo = await addSource('reindex');
  await index(repo, 'noise.ts', [[1, 4]]);
  const anchors = [{ path: 'a.ts', quote: 'return retries;' }, { path: 'a.ts', quote: "return 'walrus';" }];
  const example = { id: 'e', goldenAnchors: anchors, goldenChunkIds: null, goldenFiles: null };
  const { db, chunks, eq, and } = client;
  const [noise] = await db.select({ id: chunks.id }).from(chunks)
    .where(and(eq(chunks.repositoryId, repo), eq(chunks.filePath, 'noise.ts')));

  // The same passages in the same order: something else, then beta, then alpha.
  async function score(ranges: [number, number][], betaAt: number, alphaAt: number) {
    const ids = await index(repo, 'a.ts', ranges);
    const gold = await anchorsModule.resolveGold(repo, example);
    return metrics.computeRetrievalMetrics([noise.id, ids[betaAt], ids[alphaAt]], ['noise.ts', 'a.ts', 'a.ts'], gold);
  }
  const before = await score([[1, 4], [6, 8]], 1, 0);
  const after = await score([[1, 1], [2, 3], [4, 5], [6, 8]], 3, 1);
  assert.deepEqual(after, before);
  assert.equal(before.anchor_count, 2);
});

test('a retrieval run stores its ranking and scores per question', async () => {
  const { db, evalDatasets, evalExamples, evalRuns, evalResults, eq } = client;
  const repo = await addSource('stored');
  const [, beta] = await index(repo, 'a.ts', [[1, 4], [6, 8]]);
  const [dataset] = await db.insert(evalDatasets).values({ repositoryId: repo, name: 'd' }).returning();
  const [scored, unscored] = await db.insert(evalExamples).values([
    { datasetId: dataset.id, question: 'walrus', goldenAnchors: [{ path: 'a.ts', quote: 'walrus' }] },
    { datasetId: dataset.id, question: 'retries', goldenAnchors: [{ path: 'a.ts', quote: 'no such text' }] },
  ]).returning();

  const { runId } = await retrieval.runRetrievalEval(dataset.id, { mode: 'fts', topK: 10 }, { name: 'fts run' });

  const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, runId));
  assert.equal(metrics.runKind(run.config), 'retrieval');
  assert.equal(run.name, 'fts run');
  assert.ok(run.finishedAt);
  const summary = run.summary as { retrieval: { count: number }; unscored: number; unresolved_anchors: number };
  assert.equal(summary.unresolved_anchors, 1);
  assert.equal(summary.retrieval.count, 1);
  assert.equal(summary.unscored, 1);
  assert.equal(metrics.readRetrievalMetrics(summary.retrieval)?.hit_rate_at_k[1], 1);

  const results = await db.select().from(evalResults).where(eq(evalResults.runId, runId));
  const byExample = new Map(results.map((r) => [r.exampleId, r]));
  assert.deepEqual(byExample.get(scored.id)!.trace, [{ path: 'a.ts', startLine: 6, endLine: 8, relevant: true }]);
  assert.deepEqual(byExample.get(scored.id)!.retrievedChunkIds, [beta]);
  assert.deepEqual(byExample.get(unscored.id)!.trace, [{ path: 'a.ts', startLine: 1, endLine: 4, relevant: false }]);
});

test('a run over a source with embeddings disabled fails, naming the reason', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }));
  const { db, evalDatasets, evalExamples } = client;
  const repo = await addSource('embed-off');
  await index(repo, 'a.ts', [[6, 8]]);
  const [dataset] = await db.insert(evalDatasets).values({ repositoryId: repo, name: 'd' }).returning();
  await db.insert(evalExamples).values({ datasetId: dataset.id, question: 'walrus' });

  await assert.rejects(retrieval.runRetrievalEval(dataset.id, { mode: 'full', topK: 5 }), /embeddings disabled/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('anchors are derived from golden chunks while those still exist', async () => {
  const { db, evalDatasets, evalExamples, eq } = client;
  const repo = await addSource('derive');
  const [alpha, beta] = await index(repo, 'a.ts', [[1, 4], [6, 8]]);
  const [dataset] = await db.insert(evalDatasets).values({ repositoryId: repo, name: 'd' }).returning();
  const gone = '00000000-0000-0000-0000-000000000000';
  const [whole, partial] = await db.insert(evalExamples).values([
    { datasetId: dataset.id, question: 'whole', goldenChunkIds: [alpha, beta] },
    { datasetId: dataset.id, question: 'partial', goldenChunkIds: [alpha, gone] },
  ]).returning();

  assert.deepEqual(await anchorsModule.deriveAnchors(dataset.id), { derived: 1, skipped: [partial.id] });

  const rechunked = await index(repo, 'a.ts', [[1, 2], [3, 8]]);
  const [row] = await db.select().from(evalExamples).where(eq(evalExamples.id, whole.id));
  const gold = await anchorsModule.resolveGold(repo, row);
  assert.deepEqual(gold.unresolved, []);
  assert.equal(gold.targets.length, 2);
  assert.ok(gold.targets.every((ids) => rechunked.some((id) => ids.has(id))));
  // A second pass leaves existing anchors alone.
  assert.deepEqual(await anchorsModule.deriveAnchors(dataset.id), { derived: 0, skipped: [partial.id] });
});

test('anchors are not derived from a chunk whose text occurs twice', async () => {
  const { db, evalDatasets, evalExamples } = client;
  const repo = await addSource('derive-twice');
  const [first] = await db.insert(client.chunks).values([1, 2].map((line) => ({
    repositoryId: repo, filePath: 'a.ts', fileType: 'code', startLine: line, endLine: line, content: '  return null;', contentHash: `${line}`,
  }))).returning();
  const [dataset] = await db.insert(evalDatasets).values({ repositoryId: repo, name: 'd' }).returning();
  const [example] = await db.insert(evalExamples).values({ datasetId: dataset.id, question: 'q', goldenChunkIds: [first.id] }).returning();
  assert.deepEqual(await anchorsModule.deriveAnchors(dataset.id), { derived: 0, skipped: [example.id] });
});
