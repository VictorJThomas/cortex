// The retrieval benchmark on a synthetic project. Voyage is a fake, so nothing leaves the machine.
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';

const ROOT = path.resolve(__dirname, '../../../..');
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-bench-')));

let url: string;
let t: typeof import('@cortex/db');
let questions: typeof import('./questions');
let run: typeof import('./run');
let cache: typeof import('./cache');
let EMBED_MODEL: string;
let workspaceId: string;
let projects: import('./run').BenchProject[];

/** A word-count vector, so that texts that share words are near each other. */
function vector(text: string): number[] {
  const out = Array<number>(1024).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    out[[...word].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1024, 7)] += 1;
  }
  return out;
}

type Call = { model: string; kind: string; texts: string[] };
const calls: Call[] = [];
const live = (model: string): import('@cortex/embeddings').Voyage => ({
  async embed(texts, type, call) {
    calls.push({ model, kind: type ?? 'document', texts });
    call?.onUsage?.({ model: model as never, tokens: 10 * texts.length, input: texts });
    return texts.map(vector);
  },
  async rerank(query, documents, topK, call) {
    calls.push({ model: 'rerank', kind: 'rerank', texts: [query, ...documents] });
    call?.onUsage?.({ model: 'rerank-3', tokens: 10 * documents.length, input: documents });
    const wanted = vector(query);
    return documents
      .map((document, index) => ({
        index, document, score: vector(document).reduce((sum, v, i) => sum + Math.min(v, wanted[i]), 0) / 10,
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, topK);
  },
});

const LIMIT = 'export function limitRequests(user) {\n  return bucket(user).take();\n}';
const RETRY = 'export function retryUpload(file) {\n  return backoff(() => send(file));\n}';
const HIDDEN = 'export function zebraLedger() {\n  return marmoset();\n}';

async function addProject(name: string, embed: boolean, files: Record<string, string>) {
  const { db, repositories, documents, chunks } = t;
  const [repo] = await db.insert(repositories).values({
    workspaceId, name, kind: 'local', embedEnabled: embed, rootPath: path.join(temp, name), lastSyncedAt: new Date(),
  }).returning();
  const { embeddingText } = await import('@cortex/indexer/sync');
  for (const [file, content] of Object.entries(files)) {
    await db.insert(documents).values({
      repositoryId: repo.id, path: file, fileType: 'code', content, contentHash: file, size: content.length,
    });
    await db.insert(chunks).values({
      repositoryId: repo.id, filePath: file, fileType: 'code', startLine: 1, endLine: content.split('\n').length,
      content, contentHash: file,
      ...(embed && {
        embedding: vector(embeddingText({ content, filePath: file }, name)), embedModel: EMBED_MODEL,
      }),
    });
  }
  return { name, sourceId: repo.id, embed, synced: true };
}

before(async () => {
  url = await createMigratedScratchDb();
  process.env.DATABASE_URL = url;
  t = await import('@cortex/db');
  questions = await import('./questions');
  run = await import('./run');
  cache = await import('./cache');
  ({ EMBED_MODEL } = await import('@cortex/shared/voyage-models'));
  const [user] = await t.db.insert(t.users).values({ email: 'bench@test.local' }).returning();
  const [workspace] = await t.db.insert(t.workspaces)
    .values({ ownerId: user.id, name: 'bench', slug: 'bench' }).returning();
  workspaceId = workspace.id;
  projects = [
    await addProject('acme-api', true, {
      'src/limit.ts': LIMIT, 'src/upload.ts': RETRY, 'src/twice.ts': 'send(file);\nsend(file);',
    }),
    await addProject('quiet-box', false, { 'src/ledger.ts': HIDDEN }),
  ];
});
after(async () => {
  await t?.db.$client.end();
  fs.rmSync(temp, { recursive: true, force: true });
});

const anchor = (project: string, file: string, quote: string) => ({ project, path: file, quote });
const FILE = {
  questions: [
    {
      id: 'q01', type: 'reuse', split: 'development', question: 'How did I limit requests for each user?',
      anchors: [anchor('acme-api', 'src/limit.ts', 'export function limitRequests')],
    },
    {
      id: 'q02', type: 'decision', split: 'development', question: 'Why does the zebra ledger use a marmoset?',
      anchors: [anchor('quiet-box', 'src/ledger.ts', 'return marmoset();')],
    },
    { id: 'q03', type: 'no-answer', split: 'development', question: 'Where is the payment webhook?', anchors: [] },
    {
      id: 'q04', type: 'reuse', split: 'holdout', question: 'HOLDOUT how did I retry an upload?',
      anchors: [anchor('acme-api', 'src/upload.ts', 'export function retryUpload')],
    },
  ],
};

async function prepared() {
  const parsed = questions.parseQuestions(JSON.stringify(FILE));
  const checked = await questions.checkAnchors(parsed.questions, projects);
  assert.deepEqual([...parsed.problems, ...checked.problems], []);
  return questions.developmentOnly(parsed.questions, checked.gold);
}

const input = async (rows: import('./run').Row[], voyage: typeof live | null, dir: string) => ({
  workspaceId, projects, questions: await prepared(), rows, voyage, cache: cache.openCache(dir),
});

describe('the question file', () => {
  it('says what is wrong with each question, without quoting a holdout', () => {
    const { problems } = questions.parseQuestions(JSON.stringify({
      questions: [
        { id: 'a', type: 'reuse', split: 'development', question: 'x', anchors: [] },
        { id: 'a', type: 'decision', split: 'dev', question: 'y', anchors: [anchor('p', 'f', 'q')] },
        { id: 'b', type: 'no-answer', split: 'holdout', question: 'z', anchors: [anchor('p', 'f', 'q')] },
        { id: 'c', type: 'reuse', split: 'holdout', question: ' ', anchors: [anchor('p', 'a\\b.ts', 'q')], anchor: 1 },
      ],
    }));
    const text = problems.map((p) => `${p.id}: ${p.message}`).join('\n');
    assert.match(text, /a: .*1 to 3 anchors/);
    assert.match(text, /a: the id is used by more than one question/);
    assert.match(text, /a: split must be "development" or "holdout"/);
    assert.match(text, /b: a "no-answer" question has no anchors/);
    assert.match(text, /c: question must be text/);
    assert.match(text, /c: anchor 1: path must use "\/"/);
    assert.match(text, /c: "anchor" is not a known field/);
  });

  it('does not quote a file that is not JSON', () => {
    const { problems } = questions.parseQuestions('{"questions": [\n  {"question": "SECRET" nope');
    assert.equal(problems.length, 1);
    assert.match(problems[0].message, /not valid JSON/);
    assert.doesNotMatch(problems[0].message, /SECRET/);
  });

  it('checks every anchor against the index', async () => {
    const bad = (id: string, project: string, file: string, quote: string) =>
      ({ id, type: 'reuse', split: 'development', question: 'q', anchors: [anchor(project, file, quote)] });
    const { questions: list } = questions.parseQuestions(JSON.stringify({
      questions: [
        bad('gone', 'acme-api', 'src/limit.ts', 'no such words'),
        bad('twice', 'acme-api', 'src/twice.ts', 'send(file);'),
        bad('file', 'acme-api', 'src/other.ts', 'x'),
        bad('project', 'other', 'src/limit.ts', 'x'),
        bad('stale', 'never', 'src/limit.ts', 'x'),
        { ...bad('held', 'acme-api', 'src/limit.ts', 'no such words'), split: 'holdout' },
      ],
    }));
    const { problems } = await questions.checkAnchors(
      list, [...projects, { name: 'never', sourceId: workspaceId, embed: false, synced: false }]);
    const by = new Map(problems.map((p) => [p.id, p.message]));
    assert.match(by.get('gone')!, /anchor 1 .*quote is not in the file/);
    assert.match(by.get('twice')!, /occurs more than once/);
    assert.match(by.get('file')!, /file is not in the index/);
    assert.match(by.get('project')!, /\(other: src\/limit\.ts\): its project is not in the config/);
    assert.match(by.get('stale')!, /never been synced/);
    assert.equal(by.get('held'), 'anchor 1: the quote is not in the file as it was last synced');
  });
});

describe('a run', () => {
  const rows = () => run.planRows(projects, { modes: ['bm25', 'vector', 'hybrid', 'full'], variants: [...run.VARIANT_NAMES] });

  it('has one row per mode and vector variant, and leaves a project without embeddings out of those that send', () => {
    const list = rows();
    assert.equal(list.length, 1 + 1 + 4 * 3);
    const [bm25, subset, ...sending] = list;
    assert.equal(bm25.sourceIds.length, 2);
    assert.deepEqual(subset.sourceIds, [projects[0].sourceId]);
    for (const row of sending) assert.deepEqual(row.sourceIds, [projects[0].sourceId]);
  });

  it('plans the cost without sending anything, then keeps what was paid for', async () => {
    const dir = path.join(temp, 'cache-a');
    const before = await t.db.execute(t.sql`select id, embed_model, embedding::text from chunks order by id`);
    calls.length = 0;
    const plan = await run.runRows(await input(rows(), null, dir));
    assert.equal(calls.length, 0);
    assert.equal(plan.find((r) => r.row.label === 'bm25')!.usd, 0);
    assert.ok(plan.find((r) => r.row.label.includes('previous'))!.usd > 0);

    const first = await run.runRows(await input(rows(), live, dir));
    assert.ok(first.some((r) => r.usd > 0));
    const sent = calls.flatMap((c) => c.texts).join('\n');
    assert.doesNotMatch(sent, /HOLDOUT/);
    // Neither the text of the project without embeddings nor a question about it.
    assert.doesNotMatch(sent, /zebra|marmoset/);
    assert.ok(calls.some((c) => c.model === 'voyage-code-3' && c.kind === 'document'));
    assert.ok(calls.some((c) => c.kind === 'document' && c.texts.includes(LIMIT)), 'no path prefix');
    assert.ok(calls.some((c) => c.kind === 'document' && c.texts.includes(`acme-api > src/limit.ts\n\n${LIMIT}`)));

    calls.length = 0;
    const again = await run.runRows(await input(rows(), live, dir));
    assert.equal(calls.length, 0);
    assert.deepEqual(again.map((r) => r.usd), again.map(() => 0));
    const replan = await run.runRows(await input(rows(), null, dir));
    assert.deepEqual(replan.map((r) => r.usd), replan.map(() => 0));
    // The product's vectors are as they were.
    assert.deepEqual(await t.db.execute(t.sql`select id, embed_model, embedding::text from chunks order by id`), before);
  });

  it('counts development questions only, and says which a row left out', async () => {
    const results = await run.runRows(await input(rows(), live, path.join(temp, 'cache-b')));
    const all = run.summarize(results[0]);
    assert.deepEqual(
      [all.questions, all.leftOut, all.scored, all.found[10], all.anchors[10], all.anchorCount, all.noAnswer],
      [3, 0, 2, 2, 2, 2, 1]);
    for (const result of results) {
      assert.ok(result.questions.every((q) => q.id !== 'q04'));
      assert.ok(result.latencyMs.median >= 0 && result.latencyMs.p95 >= result.latencyMs.median);
    }
    const full = run.summarize(results.find((r) => r.row.label === 'full, current')!);
    assert.deepEqual([full.questions, full.leftOut, full.scored, full.found[5]], [2, 1, 1, 1]);
  });

  it('sweeps floors over one search per question and candidate count', async () => {
    const floor = (rerank: number) => ({ rerank, similarity: 0.35, terms: 2 });
    const swept = run.planRows(projects, {
      modes: ['full'], variants: ['current'], candidates: [1, 40], floors: [floor(0), floor(100)],
    });
    assert.deepEqual(swept.map((r) => r.candidates), [1, 40]);
    const results = await run.runRows(await input(swept, live, path.join(temp, 'cache-c')));
    const [open, shut] = run.summarize(results[1]).packs;
    assert.equal(open.anchorsIn, 1);
    assert.equal(shut.anchorsIn, 0);
    assert.equal(shut.noAnswerEmpty, 1);
  });

  it('will not use stored vectors that are incomplete', async () => {
    const [row] = await t.db.insert(t.chunks).values({
      repositoryId: projects[0].sourceId, filePath: 'src/new.ts', fileType: 'code', startLine: 1, endLine: 1,
      content: 'x', contentHash: 'x',
    }).returning();
    try {
      await assert.rejects(
        async () => run.runRows(await input(run.planRows(projects, { modes: ['vector'], variants: ['current'] }), null,
          path.join(temp, 'cache-d'))),
        /1 chunk .*cortex sync/);
      // A file the config excludes is not searched, so it needs no vector.
      const rows = run.planRows(projects, { modes: ['vector'], variants: ['current'] });
      await run.runRows({ ...await input(rows, null, path.join(temp, 'cache-d')), path: (file) => file !== 'src/new.ts' });
    } finally {
      await t.db.delete(t.chunks).where(t.eq(t.chunks.id, row.id));
    }
  });
});

describe('what a run holds and refuses', () => {
  const nothing: import('@cortex/indexer/sync').Embedder = { model: 'none', embed: async () => [] };

  it('keeps every sync out while it holds the projects, more of them than the pool has connections', async () => {
    const { syncSource, lockSource } = await import('@cortex/indexer/sync');
    const many: import('./run').BenchProject[] = [];
    for (let i = 0; i < 14; i++) many.push(await addProject(`lock-${i}`, false, {}));
    const root = path.join(temp, 'lock-13');
    fs.mkdirSync(root, { recursive: true });
    const sync = () => syncSource({ id: many[13].sourceId, root }, { embedder: nothing });

    const held = await run.holdProjects(many);
    try {
      assert.equal((await sync()).status, 'busy');
      await t.db.execute(t.sql`select 1`);
      await held.assertHeld();
    } finally {
      await held.release();
    }
    assert.equal((await sync()).status, 'synced');

    const other = await lockSource(many[3].sourceId);
    try {
      await assert.rejects(run.holdProjects(many), /"lock-3" is held by a sync or another benchmark/);
    } finally {
      await other!.release();
    }
    // A refusal keeps nothing.
    await (await run.holdProjects(many)).release();
  });

  it('gives no results when a search falls back', async () => {
    const broken = (model: string) => ({ ...live(model), rerank: async () => { throw new Error('down'); } });
    await assert.rejects(
      async () => run.runRows(await input(run.planRows(projects, { modes: ['full'], variants: ['current'] }), broken,
        path.join(temp, 'cache-e'))),
      /degraded/);
  });

  it('searches its own vectors in the order the database searches the stored ones', async () => {
    let seed = 1;
    const random = () => Array.from({ length: 1024 }, () => ((seed = (seed * 48271) % 2147483647) / 2147483647) - 0.5);
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`src/f${i}.ts`, `export const v${i} = ${i};`]));
    const many = await addProject('vectors', true, files);
    const { embeddingText } = await import('@cortex/indexer/sync');
    const vectors = new Map<string, number[]>();
    let last = random();
    for (const [i, [file, content]] of Object.entries(files).entries()) {
      // Every third one repeats the vector before it, so that ties are ordered too.
      last = i % 3 === 2 ? last : random();
      vectors.set(embeddingText({ content, filePath: file }, 'vectors'), last);
      await t.db.update(t.chunks).set({ embedding: last })
        .where(t.and(t.eq(t.chunks.repositoryId, many.sourceId), t.eq(t.chunks.filePath, file)));
    }
    const query = random();
    const voyage: import('@cortex/embeddings').Voyage = {
      embed: async (texts, type) => texts.map((text) => (type === 'query' ? query : vectors.get(text)!)),
      rerank: live('x').rerank,
    };
    const client = cache.cachedVoyage(cache.openCache(path.join(temp, 'cache-f')), 'voyage-code-4', voyage, cache.newMeter());
    const held = await run.variantIndex([many], [many.sourceId], 'current', client);
    const scope = (await t.resolveScope({ mode: 'local', workspaceId, sourceIds: [many.sourceId] }))!;
    const { retrieve } = await import('@cortex/embeddings');
    const search = async (vectorSearch?: typeof held) => (await retrieve(scope, 'q', {
      mode: 'vector', topK: 30, voyage: client, patient: true, vectorSearch,
    })).evidence.map((e) => e.chunkId);
    const stored = await search();
    assert.equal(stored.length, 30);
    assert.deepEqual(await search(held), stored);
    const rule = (file: string) => file !== 'src/f0.ts';
    const allowed = await retrieve(scope, 'q', {
      mode: 'vector', topK: 30, voyage: client, patient: true, vectorSearch: held, path: rule,
    });
    assert.equal(allowed.evidence.length, 29);
  });

  it('asks the search before a rerank, and sends nothing it refuses', async () => {
    let asked: string[] = [];
    const client = cache.cachedVoyage(cache.openCache(path.join(temp, 'cache-i')), 'voyage-code-4', live('voyage-code-4'),
      cache.newMeter());
    calls.length = 0;
    await assert.rejects(client.rerank('q', ['one'], 1, {
      beforeRequest: async (input = []) => { asked = input; throw new Error('not allowed now'); },
    }), /not allowed now/);
    assert.deepEqual([asked, calls.length], [['one'], 0]);
  });

  it('charges nothing for a request the provider refused to bill, and prices each half by its own text', async (tc) => {
    const { VoyageClient, estimateTokens } = await import('@cortex/embeddings');
    const { voyageCost } = await import('@cortex/shared/pricing');
    const texts = ['a'.repeat(3000), 'b'.repeat(3000), 'c'.repeat(3000), 'd'.repeat(3000)];
    const tokens = (input: string[]) => input.reduce((sum, text) => sum + estimateTokens(text), 0);
    let limited = false;
    tc.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const { input } = JSON.parse(init.body as string) as { input: string[] };
      if (input.length > 2) return new Response('max allowed tokens per submitted batch', { status: 400 });
      if (!limited) {
        limited = true;
        return new Response('slow down', { status: 429 });
      }
      const data = input.map((_, index) => ({ index, embedding: Array(1024).fill(0.1) }));
      return new Response(JSON.stringify({ data, usage: { total_tokens: tokens(input) } }));
    });
    const estimate = voyageCost('voyage-code-4', tokens(texts));
    const guard = cache.newGuard(estimate);
    const meter = cache.newMeter();
    const client = cache.cachedVoyage(cache.openCache(path.join(temp, 'cache-j')), 'voyage-code-4',
      new VoyageClient('fake-key'), meter, guard);
    assert.equal((await client.embed(texts, 'document')).length, 4);
    assert.equal(guard.refused, null);
    assert.equal(guard.unknown, false);
    assert.ok(Math.abs(guard.spent - estimate) < 1e-12, `${guard.spent} of ${estimate}`);
  });

  for (const kind of ['embed', 'rerank'] as const) {
    it(`counts the estimate of a ${kind} answered without usage, and stops at the limit`, async (tc) => {
      const { VoyageClient, estimateTokens } = await import('@cortex/embeddings');
      const { voyageCost } = await import('@cortex/shared/pricing');
      let sent = 0;
      tc.mock.method(globalThis, 'fetch', async () => {
        sent++;
        const data = kind === 'embed'
          ? [{ index: 0, embedding: Array(1024).fill(0.1) }] : [{ index: 0, relevance_score: 0.9 }];
        return new Response(JSON.stringify({ data }));
      });
      const text = 'a'.repeat(3000);
      const [model, tokens] = kind === 'embed'
        ? ['voyage-code-4' as const, estimateTokens(text)]
        : ['rerank-3' as const, estimateTokens('q') + estimateTokens(text)];
      const estimate = voyageCost(model, tokens);
      // Room for one request within the margin, not for two.
      const guard = cache.newGuard(estimate);
      const meter = cache.newMeter();
      const client = cache.cachedVoyage(cache.openCache(path.join(temp, `cache-k-${kind}`)), 'voyage-code-4',
        new VoyageClient('fake-key'), meter, guard);
      const request = (query: string) => (kind === 'embed'
        ? client.embed([query + text.slice(1)], 'document') : client.rerank(query, [text], 1));
      await request('q');
      assert.ok(Math.abs(guard.spent - estimate) < 1e-12, `${guard.spent} of ${estimate}`);
      assert.deepEqual([meter.unknown, guard.unknown], [true, true]);
      await assert.rejects(request('r'), /more than 25% above the estimate/);
      assert.equal(sent, 1);
    });
  }

  it('reads a cache whose lines cross the pieces it is read in', () => {
    const dir = path.join(temp, 'cache-g');
    const entries = Array.from({ length: 400 }, (_, i) => ({ k: `k${i}`, ms: i, v: 'A'.repeat(5000 + i) }));
    cache.openCache(dir).put(entries);
    fs.appendFileSync(path.join(dir, 'voyage.jsonl'), '{"k":"cut');
    const read = cache.openCache(dir);
    for (const { k, v } of entries) assert.equal(read.get(k)?.v, v);
    assert.equal(read.get('cut'), undefined);
  });

  it('stops before a request that would take the spend past the margin over the estimate', async () => {
    const rows = run.planRows(projects, { modes: ['vector'], variants: ['previous'] });
    const guard = cache.newGuard(0);
    calls.length = 0;
    await assert.rejects(
      async () => run.runRows({ ...await input(rows, live, path.join(temp, 'cache-h')), guard }),
      /more than 25% above the estimate/);
    assert.equal(calls.length, 0);
  });
});

describe('cortex bench retrieval', () => {
  const config = path.join(temp, 'home');
  const preload = path.join(temp, 'fake-fetch.mjs');

  before(async () => {
    fs.writeFileSync(preload, `
import { appendFileSync, existsSync } from 'node:fs';
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const rerank = String(url).endsWith('rerank');
  if (process.env.SENT_LOG) appendFileSync(process.env.SENT_LOG, String(url) + '\\n');
  if (process.env.BODY_LOG) appendFileSync(process.env.BODY_LOG, init.body + '\\n');
  while (process.env.RELEASE_FILE && !existsSync(process.env.RELEASE_FILE)) await new Promise((r) => setTimeout(r, 50));
  if (rerank && process.env.FAIL_RERANK) return new Response('PROVIDER-BODY', { status: 400 });
  const data = rerank
    ? body.documents.slice(0, body.top_k).map((_, index) => ({ index, relevance_score: 0.9 }))
    : body.input.map((_, index) => ({ index, embedding: Array(1024).fill(0.1) }));
  const texts = rerank ? body.documents.map((d) => body.query + d) : body.input;
  const total_tokens = texts.reduce((sum, t) => sum + Math.ceil(t.length / 4), 0) * Number(process.env.TOKEN_FACTOR ?? 1);
  return new Response(JSON.stringify({ data, usage: { total_tokens } }), { status: 200 });
};
`);
    fs.mkdirSync(path.join(config, 'evals'), { recursive: true });
  });

  const cli = (args: string[], env: Record<string, string> = {}) => {
    const done = spawnSync(process.execPath, [
      '--import', 'tsx', '--import', pathToFileURL(preload).href, path.join(ROOT, 'apps/cli/src/index.ts'),
      'bench', 'retrieval', ...args,
    ], {
      cwd: ROOT, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CORTEX_CONFIG_DIR: config, VOYAGE_API_KEY: 'test', ...env },
    });
    return { status: done.status, stdout: done.stdout, out: done.stdout + done.stderr };
  };

  /** The CLI makes its own workspace, so the project is indexed by its own commands. */
  before(async () => {
    const root = path.join(temp, 'synthetic-shop');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/limit.ts'), `${LIMIT}\n`);
    fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({
      databaseUrl: url, projects: [{ name: 'synthetic-shop', root }],
    }));
    const synced = spawnSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'apps/cli/src/index.ts'), 'sync'], {
      cwd: ROOT, encoding: 'utf8', timeout: 90_000, env: { ...process.env, CORTEX_CONFIG_DIR: config },
    });
    assert.equal(synced.status, 0, synced.stderr);
  });

  const write = (quote: string) => fs.writeFileSync(path.join(config, 'evals/reuse.json'), JSON.stringify({
    questions: [
      { ...FILE.questions[0], anchors: [anchor('synthetic-shop', 'src/limit.ts', quote)] },
      { ...FILE.questions[3], anchors: [anchor('synthetic-shop', 'src/limit.ts', 'bucket(user)')] },
    ],
  }));

  it('checks the file without searching', () => {
    write('nothing like this');
    const bad = cli(['--check']);
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, /q01: anchor 1 .*quote is not in the file/);

    write('export function limitRequests');
    const good = cli(['--check']);
    assert.equal(good.status, 0, good.out);
    assert.match(good.stdout, /2 questions, no problems/);
    assert.match(good.stdout, /development 1 of 12, holdout 1 of 18/);
    assert.doesNotMatch(good.out, /bm25|found@|bucket\(user\)/);
    assert.ok(!fs.existsSync(path.join(config, 'evals/results')));
  });

  it('does not run past a development question that shares its id with a holdout one', () => {
    const at = [anchor('synthetic-shop', 'src/limit.ts', 'export function limitRequests')];
    fs.writeFileSync(path.join(config, 'evals/reuse.json'), JSON.stringify({
      questions: [
        { ...FILE.questions[3], id: 'q09', anchors: at },
        { ...FILE.questions[0], id: 'q09', anchors: at },
        { ...FILE.questions[0], anchors: at },
      ],
    }));
    const done = cli([]);
    assert.equal(done.status, 1, done.out);
    assert.match(done.out, /--check/);
  });

  it('writes a results file and prints no name', () => {
    write('export function limitRequests');
    const done = cli([]);
    assert.equal(done.status, 0, done.out);
    assert.match(done.stdout, /bm25/);
    assert.match(done.stdout, /1 of 1/);
    assert.match(done.stdout, /1 holdout question not run/);
    assert.doesNotMatch(done.stdout, /synthetic-shop|HOLDOUT|limit requests|cortex-bench-/);
    const dir = path.join(config, 'evals/results');
    const [file] = fs.readdirSync(dir);
    const result = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    assert.match(result.git.sha, /^[0-9a-f]{40}$/);
    assert.equal(typeof result.git.dirty, 'boolean');
    assert.equal(result.projects[0].chunks, 1);
    assert.equal(result.rows[0].questions[0].anchors[0].rank, 1);
    assert.doesNotMatch(JSON.stringify(result), /bucket|HOLDOUT|q04/);
  });

  it('asks for --yes before it pays', () => {
    const file = path.join(config, 'config.json');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    value.projects[0].embed = true;
    fs.writeFileSync(file, JSON.stringify(value));
    const embedded = spawnSync(process.execPath, [
      '--import', 'tsx', '--import', pathToFileURL(preload).href, path.join(ROOT, 'apps/cli/src/index.ts'), 'sync',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 90_000, env: { ...process.env, CORTEX_CONFIG_DIR: config, VOYAGE_API_KEY: 'test' } });
    assert.equal(embedded.status, 0, embedded.stderr);

    const asked = cli([]);
    assert.equal(asked.status, 1, asked.out);
    assert.match(asked.out, /full, previous.*\$0\.\d+/);
    assert.match(asked.out, /--yes/);
    const paid = cli(['--yes']);
    assert.equal(paid.status, 0, paid.out);
    assert.match(paid.stdout, /full, previous-no-prefix/);
    const swept = cli(['--yes', '--sweep-candidates', '10,40', '--floor-rerank', '0.2,0.3']);
    assert.equal(swept.status, 0, swept.out);
    assert.match(swept.stdout, /found@10 +MRR +anchors in pack.*median ms/);
  });

  it('refuses a floor that no swept mode reads', () => {
    for (const [args, modes] of [
      [['--floor-similarity', '0.1,0.5'], 'vector, hybrid'],
      [['--floor-terms', '1,2'], 'bm25, hybrid'],
      [['--mode', 'bm25', '--floor-rerank', '0.2'], 'full'],
    ] as const) {
      const done = cli([...args]);
      assert.equal(done.status, 1, done.out);
      assert.ok(done.out.includes(`${args.at(-2)} is read only by ${modes}`), done.out);
    }
    const mixed = cli(['--mode', 'bm25,full', '--floor-terms', '1,2', '--yes']);
    assert.equal(mixed.status, 0, mixed.out);
    // A mode that does not read a floor shows none, on one line.
    assert.equal(mixed.stdout.split('\n').filter((line) => /^full, current +40 /.test(line) && / - /.test(line)).length, 1);
  });

  const results = () => fs.readdirSync(path.join(config, 'evals/results')).length;
  const forget = () => fs.rmSync(path.join(config, 'evals/cache'), { recursive: true, force: true });

  /** Starts a run that waits inside its first request to the provider, until `release`. */
  function paused(env: Record<string, string> = {}) {
    forget();
    const log = path.join(temp, 'sent.log');
    const release = path.join(temp, 'release');
    fs.rmSync(log, { force: true });
    fs.rmSync(release, { force: true });
    const child = spawn(process.execPath, [
      '--import', 'tsx', '--import', pathToFileURL(preload).href, path.join(ROOT, 'apps/cli/src/index.ts'),
      'bench', 'retrieval', '--yes',
    ], {
      cwd: ROOT,
      timeout: 90_000,
      env: { ...process.env, CORTEX_CONFIG_DIR: config, VOYAGE_API_KEY: 'test', SENT_LOG: log, RELEASE_FILE: release, ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const done = new Promise<{ status: number | null; out: string }>((resolve) =>
      child.on('close', (status) => resolve({ status, out })));
    return {
      done,
      release: () => fs.writeFileSync(release, ''),
      requests: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0),
      async sending() {
        while (!fs.existsSync(log)) {
          assert.equal(child.exitCode, null, out);
          await new Promise((r) => setTimeout(r, 50));
        }
      },
    };
  }

  it('keeps a sync out for as long as it runs', async () => {
    const before = results();
    const bench = paused();
    await bench.sending();
    const sync = spawnSync(process.execPath, ['--import', 'tsx', path.join(ROOT, 'apps/cli/src/index.ts'), 'sync'], {
      cwd: ROOT, encoding: 'utf8', timeout: 90_000, env: { ...process.env, CORTEX_CONFIG_DIR: config },
    });
    bench.release();
    const done = await bench.done;
    assert.match(sync.stdout, /busy/);
    assert.equal(done.status, 0, done.out);
    assert.equal(results(), before + 1);
  });

  it('sends nothing more once embeddings are switched off, and says what it spent', async () => {
    const file = path.join(config, 'config.json');
    const on = fs.readFileSync(file, 'utf8');
    const before = results();
    const bench = paused();
    await bench.sending();
    const off = JSON.parse(on);
    off.projects[0].embed = false;
    fs.writeFileSync(file, JSON.stringify(off));
    bench.release();
    try {
      const done = await bench.done;
      assert.equal(done.status, 1, done.out);
      assert.match(done.out, /turned off/);
      assert.match(done.out, /Spent \$/);
      assert.equal(bench.requests(), 1);
      assert.equal(results(), before);
    } finally {
      fs.writeFileSync(file, on);
    }
  });

  it('writes no results when a search falls back, and says what it spent', () => {
    forget();
    const before = results();
    const done = cli(['--yes'], { FAIL_RERANK: '1' });
    assert.equal(done.status, 1, done.out);
    assert.match(done.out, /degraded/);
    assert.match(done.out, /Spent \$/);
    assert.doesNotMatch(done.out, /PROVIDER-BODY/);
    assert.equal(results(), before);
  });

  it('stops a run that costs more than it said it would', () => {
    forget();
    const before = results();
    const done = cli(['--yes'], { TOKEN_FACTOR: '100' });
    assert.equal(done.status, 1, done.out);
    assert.match(done.stdout, /not a ceiling.*25%/);
    assert.match(done.out, /more than 25% above the estimate/);
    assert.match(done.out, /Spent \$/);
    assert.equal(results(), before);
  });

  describe('what the config allows now', () => {
    const file = () => path.join(config, 'config.json');
    const bodies = path.join(temp, 'bodies.log');
    const sent = () => (fs.existsSync(bodies) ? fs.readFileSync(bodies, 'utf8') : '');
    let synced: string;
    const configure = (change: Record<string, unknown>) => {
      const value = JSON.parse(synced);
      Object.assign(value.projects[0], change);
      fs.writeFileSync(file(), JSON.stringify(value));
    };
    const ask = (...quotes: [string, string][]) => fs.writeFileSync(path.join(config, 'evals/reuse.json'), JSON.stringify({
      questions: quotes.map(([source, quote], i) => (
        { ...FILE.questions[0], id: `q${i + 1}`, anchors: [anchor('synthetic-shop', source, quote)] })),
    }));
    const limit: [string, string] = ['src/limit.ts', 'export function limitRequests'];
    const secret: [string, string] = ['src/private.ts', 'export function pangolin'];

    before(() => {
      // Indexed before any exclude, so only the rule applied on reading can keep it in.
      fs.writeFileSync(path.join(temp, 'synthetic-shop/src/private.ts'),
        'export function pangolin(user) {\n  return limitRequests(user);\n}\n');
      const done = spawnSync(process.execPath, [
        '--import', 'tsx', '--import', pathToFileURL(preload).href, path.join(ROOT, 'apps/cli/src/index.ts'), 'sync',
      ], { cwd: ROOT, encoding: 'utf8', timeout: 90_000, env: { ...process.env, CORTEX_CONFIG_DIR: config, VOYAGE_API_KEY: 'test' } });
      assert.equal(done.status, 0, done.stderr);
      synced = fs.readFileSync(file(), 'utf8');
    });
    afterEach(() => {
      fs.writeFileSync(file(), synced);
      fs.rmSync(bodies, { force: true });
    });

    it('never sends or counts a file excluded before the run', () => {
      configure({ exclude: ['src/private.ts'] });
      ask(limit, secret);
      const checked = cli(['--check']);
      assert.equal(checked.status, 1, checked.out);
      assert.match(checked.out, /q2: anchor 1 .*excluded/);

      ask(limit);
      forget();
      fs.rmSync(path.join(config, 'evals/results'), { recursive: true, force: true });
      const done = cli(['--yes'], { BODY_LOG: bodies });
      assert.equal(done.status, 0, done.out);
      assert.match(sent(), /limitRequests/);
      assert.doesNotMatch(sent(), /pangolin|private\.ts/);
      const dir = path.join(config, 'evals/results');
      const result = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
      const [project] = result.projects;
      assert.deepEqual([project.files, project.chunks, project.current], [1, 1, 1]);
    });

    it('stops, and sends no more, when a file is excluded during the run', async () => {
      ask(limit);
      const before = results();
      const bench = paused({ BODY_LOG: bodies });
      await bench.sending();
      configure({ exclude: ['src/private.ts'] });
      bench.release();
      const done = await bench.done;
      assert.equal(done.status, 1, done.out);
      assert.match(done.out, /config/);
      assert.equal(bench.requests(), 1);
      assert.doesNotMatch(sent(), /pangolin|private\.ts/);
      assert.equal(results(), before);
    });

    it('does not benchmark a project whose index the config no longer describes', () => {
      ask(limit);
      configure({ include: ['dist/**'] });
      const done = cli([], { BODY_LOG: bodies });
      assert.equal(done.status, 1, done.out);
      assert.match(done.out, /"synthetic-shop".*cortex sync/);
      assert.equal(sent(), '');
      const checked = cli(['--check']);
      assert.equal(checked.status, 1, checked.out);
      assert.match(checked.out, /"synthetic-shop".*cortex sync/);
    });
  });
});
