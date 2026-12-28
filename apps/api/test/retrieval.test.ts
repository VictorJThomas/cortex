// Scoped retrieval: isolation, failure handling and the index cache. Voyage is always faked.
import { describe, it, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Scope } from '@cortex/db';
import type { Voyage } from '@cortex/embeddings';
import { startTestApp, createUser, createRepo, type TestApp } from './setup';

let t: TestApp;
// Loaded after startTestApp() has set the environment the database client reads.
let resolveScope: typeof import('@cortex/db').resolveScope;
let retrieve: typeof import('@cortex/embeddings').retrieve;
let VoyageClient: typeof import('@cortex/embeddings').VoyageClient;
let VoyageError: typeof import('@cortex/embeddings').VoyageError;
let EMBED_MODEL: string;

const vec = (first: number) => Array.from({ length: 1024 }, (_, i) => (i === 0 ? first : i === 1 ? 1 : 0));

function fakeVoyage(fail: { embed?: boolean; rerank?: boolean } = {}) {
  const seen = { embed: [] as string[][], rerank: [] as string[][] };
  const voyage: Voyage = {
    async embed(texts) {
      seen.embed.push(texts);
      if (fail.embed) throw new Error('embed down');
      return texts.map(() => vec(1));
    },
    // Reverses the order, so that a rerank is visible in the result.
    async rerank(_query, documents, topK) {
      seen.rerank.push(documents);
      if (fail.rerank) throw new Error('rerank down');
      return documents.map((document, index) => ({ index, document, score: (index + 1) / 100 })).reverse().slice(0, topK);
    },
  };
  return { voyage, seen };
}

type Tenant = {
  cookie: string; userId: string; workspaceId: string; repoId: string; marker: string; scope: Scope;
};

const chunk = (repositoryId: string, filePath: string, content: string, embedding: number[] | null, startLine = 1) => ({
  repositoryId, filePath, fileType: 'code', startLine, endLine: startLine, content, contentHash: content, embedding,
  embedModel: embedding && EMBED_MODEL,
});

async function scopeFor(userId: string, workspaceId: string, sourceIds: string[]) {
  const scope = await resolveScope({ mode: 'hosted', userId, workspaceId, sourceIds });
  assert.ok(scope);
  return scope;
}

/** A source holding the same text as every other tenant's, told apart by the marker. */
async function tenant(marker: string): Promise<Tenant> {
  const user = await createUser(t, marker);
  const repoId = await createRepo(t, user.workspaceId, marker);
  await t.db.insert(t.schema.chunks).values([
    chunk(repoId, `${marker}/session.ts`, `export function guardSession() {} // ${marker}`, vec(1)),
    chunk(repoId, `${marker}/other.ts`, `the session cookie is read here // ${marker}`, vec(0)),
    chunk(repoId, `${marker}/walrus.ts`, `walrus // ${marker}`, vec(-1)),
  ]);
  return {
    cookie: user.cookie, userId: user.id, workspaceId: user.workspaceId, repoId, marker,
    scope: await scopeFor(user.id, user.workspaceId, [repoId]),
  };
}

let a: Tenant;
let b: Tenant;

before(async () => {
  t = await startTestApp();
  ({ resolveScope } = await import('@cortex/db'));
  ({ retrieve, VoyageClient, VoyageError, EMBED_MODEL } = await import('@cortex/embeddings'));
  a = await tenant('alpha-tenant');
  b = await tenant('bravo-tenant');
});
after(async () => { await t?.close(); });

const MODES = ['bm25', 'vector', 'hybrid', 'full', 'fts'] as const;

describe('isolation', () => {
  for (const mode of MODES) {
    it(`${mode} returns and reranks only chunks of the scope`, async () => {
      const { voyage, seen } = fakeVoyage();
      const { evidence, degraded } = await retrieve(a.scope, 'session', { mode, voyage, rerank: true, topK: 20 });
      assert.deepEqual(degraded, []);
      assert.ok(evidence.length > 0);
      for (const e of evidence) assert.equal(e.sourceId, a.repoId);
      assert.ok(!JSON.stringify([evidence, seen.rerank]).includes(b.marker));
      assert.equal(seen.rerank.length, 1);
    });
  }

  it('returns and calls nothing for an empty scope', async () => {
    const { voyage, seen } = fakeVoyage();
    const empty = await scopeFor(a.userId, a.workspaceId, []);
    assert.deepEqual(await retrieve(empty, 'session', { voyage }), { evidence: [], degraded: [] });
    assert.deepEqual(seen, { embed: [], rerank: [] });
  });

  it('hides another source from the file readers and tools', async () => {
    const agent = await import('@cortex/agent');
    const path = `${b.marker}/session.ts`;
    assert.equal(await agent.readIndexedFile(a.scope, b.repoId, path), null);
    assert.deepEqual(await agent.listIndexedFiles(a.scope, b.repoId), []);
    assert.ok(await agent.readIndexedFile(b.scope, b.repoId, path));

    const ctx = { scope: a.scope, repositoryId: b.repoId, userId: a.userId };
    assert.deepEqual(await agent.readFile.handler({ file_path: path }, ctx), {
      error: `File not found in indexed repository: ${path}`,
    });
    assert.deepEqual(await agent.listDirectory.handler({}, ctx), { directory: '/', entries: [] });
  });

  it('keeps the search tool in scope and in its output shape, with Voyage unreachable', async () => {
    const { searchCodebase } = await import('@cortex/agent');
    const out = await searchCodebase.handler(
      { query: 'session' }, { scope: a.scope, repositoryId: a.repoId, userId: a.userId },
    ) as { results: Record<string, unknown>[]; degraded?: string[] };
    assert.ok(out.results.length > 0);
    assert.ok(out.degraded?.length);
    assert.deepEqual(Object.keys(out.results[0]), [
      'id', 'file_path', 'start_line', 'end_line', 'symbol', 'symbol_kind', 'score', 'content',
    ]);
    assert.ok(!JSON.stringify(out).includes(b.marker));
    t.externalCalls.length = 0;
  });

  it('keeps the API routes in scope', async () => {
    const res = await t.app.request('/retrieve', {
      method: 'POST', headers: { Cookie: a.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repositoryId: a.repoId, query: 'session', mode: 'bm25' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { results: { repositoryId: string; filePath: string; score: number }[]; degraded: string[] };
    assert.equal(body.results.length, 2);
    assert.ok(body.results.every((r) => r.repositoryId === a.repoId && r.filePath.startsWith(a.marker) && r.score > 0));
    assert.deepEqual(body.degraded, []);

    const chunks = await t.app.request(`/chunks/${a.repoId}`, { headers: { Cookie: a.cookie } });
    const listed = await chunks.text();
    assert.ok(listed.includes(a.marker) && !listed.includes(b.marker));
  });
});

describe('provenance', () => {
  it('records each channel, with the words of the query', async () => {
    const { voyage } = fakeVoyage();
    const { evidence } = await retrieve(a.scope, 'Sessions guarded', { voyage, mode: 'hybrid' });
    const top = evidence[0];
    assert.equal(top.path, `${a.marker}/session.ts`);
    assert.equal(top.provenance.bm25?.rank, 1);
    assert.deepEqual(top.provenance.bm25?.terms.sort(), ['Sessions', 'guarded']);
    assert.equal(top.provenance.vector?.rank, 1);
    assert.ok(Math.abs(top.provenance.vector!.similarity - 1) < 1e-6);
    assert.equal(top.provenance.rrf, 2 / 61);
    assert.equal(top.provenance.rerank, undefined);
    assert.equal(top.symbol, null);
    assert.equal(top.part, 0);
  });

  it('records the rerank order', async () => {
    const { voyage, seen } = fakeVoyage();
    const { evidence } = await retrieve(a.scope, 'session', { voyage, topK: 2 });
    assert.deepEqual(evidence.map((e) => e.provenance.rerank?.rank), [1, 2]);
    assert.equal(evidence[0].content, seen.rerank[0].at(-1));
  });
});

describe('vectors of another model', () => {
  const PARTIAL = 'semantic search is partial: some chunks have no embedding';
  const NONE = 'semantic search unavailable: nothing in scope has embeddings';

  async function source(name: string, ...models: (string | null)[]) {
    const repoId = await createRepo(t, a.workspaceId, name);
    await t.db.insert(t.schema.chunks).values(models.map((embedModel, i) =>
      ({ ...chunk(repoId, `${name}-${i}.ts`, `gazebo ${name} ${i}`, vec(1)), embedModel })));
    return scopeFor(a.userId, a.workspaceId, [repoId]);
  }

  it('are never compared, and a partly embedded scope says so', async () => {
    const scope = await source('half-moved', EMBED_MODEL, 'voyage-code-3', null);
    const { evidence, degraded } = await retrieve(scope, 'gazebo', { mode: 'vector', voyage: fakeVoyage().voyage });
    assert.deepEqual(evidence.map((e) => e.path), ['half-moved-0.ts']);
    assert.deepEqual(degraded, [PARTIAL]);
  });

  it('leave keyword search alone when there is no other vector', async () => {
    const scope = await source('not-moved', 'voyage-code-3');
    const { voyage, seen } = fakeVoyage();
    const { evidence, degraded } = await retrieve(scope, 'gazebo', { mode: 'hybrid', voyage });
    assert.deepEqual(evidence.map((e) => [e.path, Boolean(e.provenance.vector)]), [['not-moved-0.ts', false]]);
    assert.deepEqual(degraded, [NONE]);
    assert.deepEqual(seen.embed, []);
  });
});

describe('sources with embeddings disabled', () => {
  const RERANK_SKIPPED = 'rerank skipped: a source in scope has embeddings disabled; results are in fused order';
  const PARTIAL_RERANK = 'rerank is partial: sources with embeddings disabled are not reranked and keep their fused places';
  const NOT_SENT = 'semantic search unavailable: embeddings are disabled for every source in scope';

  /** A source with stored vectors; disabled ones keep them from before the switch. */
  async function source(name: string, embedEnabled: boolean, vector = vec(1)) {
    const repoId = await createRepo(t, a.workspaceId, name);
    await t.db.update(t.schema.repositories).set({ embedEnabled }).where(t.schema.eq(t.schema.repositories.id, repoId));
    await t.db.insert(t.schema.chunks).values(chunk(repoId, `${name}.ts`, `lantern ${name}`, vector));
    return repoId;
  }

  it('sends nothing to Voyage when every source in scope is disabled', async () => {
    const ids = [await source('off-one', false), await source('off-two', false)];
    const scope = await scopeFor(a.userId, a.workspaceId, ids);
    for (const mode of MODES) {
      const { voyage, seen } = fakeVoyage();
      const { evidence, degraded } = await retrieve(scope, 'lantern', { mode, voyage, rerank: true });
      assert.deepEqual(seen, { embed: [], rerank: [] }, mode);
      assert.equal(evidence.length, 2, mode);
      assert.ok(evidence.every((e) => !e.provenance.vector && !e.provenance.rerank), mode);
      assert.ok(degraded.includes(RERANK_SKIPPED), mode);
      assert.equal(degraded.includes(NOT_SENT), mode === 'vector' || mode === 'hybrid' || mode === 'full', mode);
    }
  });

  it('embeds the query and reranks the text of the enabled sources only, in a mixed scope', async () => {
    const on = await source('mixed-on', true, vec(0));
    const off = await source('mixed-off', false);
    const scope = await scopeFor(a.userId, a.workspaceId, [on, off]);
    const { voyage, seen } = fakeVoyage();
    const { evidence, degraded } = await retrieve(scope, 'lantern', { voyage });
    assert.deepEqual(seen, { embed: [['lantern']], rerank: [['lantern mixed-on']] });
    assert.deepEqual(evidence.filter((e) => e.provenance.rerank).map((e) => e.sourceId), [on]);
    assert.deepEqual(evidence.filter((e) => e.provenance.vector).map((e) => e.sourceId), [on]);
    assert.ok(evidence.some((e) => e.sourceId === off && e.provenance.bm25));
    assert.deepEqual(degraded, [PARTIAL_RERANK]);

    const vectorOnly = await retrieve(scope, 'lantern', { voyage, mode: 'vector' });
    assert.deepEqual(vectorOnly.evidence.map((e) => e.sourceId), [on]);
  });

  it('keeps a disabled source in its fused place while the rest is reranked', async () => {
    const scope = await scopeFor(a.userId, a.workspaceId, [
      await source('order-a', true), await source('order-b', false), await source('order-c', true),
    ]);
    const fused = await retrieve(scope, 'lantern', { voyage: fakeVoyage().voyage, mode: 'bm25' });
    const { voyage, seen } = fakeVoyage(); // reverses the order of what it is sent
    const { evidence } = await retrieve(scope, 'lantern', { voyage, mode: 'bm25', rerank: true });
    assert.deepEqual(seen.rerank.map((docs) => [...docs].sort()), [['lantern order-a', 'lantern order-c']]);
    const paths = fused.evidence.map((e) => e.path);
    const sent = paths.filter((path) => path !== 'order-b.ts').reverse();
    assert.deepEqual(evidence.map((e) => e.path), paths.map((path) => (path === 'order-b.ts' ? path : sent.shift())));
  });

  it('reports a partial rerank only when one happened', async () => {
    const off = await source('said-off', false);
    // Repeats the word, so that it ranks first.
    await t.db.update(t.schema.chunks).set({ content: 'lantern lantern lantern' })
      .where(t.schema.eq(t.schema.chunks.repositoryId, off));
    const scope = await scopeFor(a.userId, a.workspaceId, [off, await source('said-on', true)]);
    const run = async (options: Parameters<typeof retrieve>[2]) =>
      (await retrieve(scope, 'lantern', { mode: 'bm25', rerank: true, ...options })).degraded;
    assert.deepEqual(await run({ voyage: fakeVoyage().voyage }), [PARTIAL_RERANK]);
    assert.deepEqual(await run({ voyage: null }), ['rerank unavailable: results are in fused order']);
    assert.deepEqual(await run({ voyage: fakeVoyage({ rerank: true }).voyage }), ['rerank unavailable: results are in fused order']);
    // The only result on the page is from the disabled source.
    const { voyage, seen } = fakeVoyage();
    assert.deepEqual(await run({ voyage, topK: 1 }), []);
    assert.deepEqual(seen.rerank, []);
  });

  it('does not embed when only the disabled source of a mixed scope has vectors', async () => {
    const on = await source('bare-on', true);
    await t.db.update(t.schema.chunks).set({ embedding: null }).where(t.schema.eq(t.schema.chunks.repositoryId, on));
    const scope = await scopeFor(a.userId, a.workspaceId, [on, await source('bare-off', false)]);
    const { voyage, seen } = fakeVoyage();
    await retrieve(scope, 'lantern', { voyage });
    assert.deepEqual(seen, { embed: [], rerank: [['lantern bare-on']] });
  });

  it('embeds and reranks as before when every source is enabled', async () => {
    const scope = await scopeFor(a.userId, a.workspaceId, [await source('all-on-one', true), await source('all-on-two', true)]);
    const { voyage, seen } = fakeVoyage();
    const { evidence, degraded } = await retrieve(scope, 'lantern', { voyage });
    assert.deepEqual(seen.embed, [['lantern']]);
    assert.deepEqual(seen.rerank.map((docs) => [...docs].sort()), [['lantern all-on-one', 'lantern all-on-two']]);
    assert.ok(evidence.every((e) => e.provenance.vector && e.provenance.rerank));
    assert.deepEqual(degraded, []);
  });
});

describe('what packing needs', () => {
  it('records the position of each result, reranked or not', async () => {
    for (const options of [{ mode: 'bm25' }, { mode: 'full' }] as const) {
      const { evidence } = await retrieve(a.scope, 'session', { ...options, voyage: fakeVoyage().voyage });
      assert.ok(evidence.length > 1);
      assert.deepEqual(evidence.map((e) => e.position), evidence.map((_, i) => i + 1), options.mode);
    }
  });

  it('says that a line was cut, also when only its first part is found', async () => {
    const repoId = await createRepo(t, a.workspaceId, 'long-line');
    await t.db.insert(t.schema.chunks).values([
      { ...chunk(repoId, 'min.js', 'heron', null), part: 0 },
      { ...chunk(repoId, 'min.js', 'rest of it', null), part: 1 },
      chunk(repoId, 'whole.js', 'heron', null),
    ]);
    const scope = await scopeFor(a.userId, a.workspaceId, [repoId]);
    const { evidence } = await retrieve(scope, 'heron', { mode: 'bm25', voyage: null });
    assert.deepEqual(evidence.map((e) => [e.path, e.part, e.cut]).sort(), [['min.js', 0, true], ['whole.js', 0, false]]);
  });
});

describe('failures', () => {
  it('falls back to BM25 when the query cannot be embedded', async () => {
    for (const mode of ['full', 'vector'] as const) {
      const { voyage, seen } = fakeVoyage({ embed: true });
      const { evidence, degraded } = await retrieve(a.scope, 'session', { voyage, mode });
      assert.equal(evidence.length, 2);
      assert.ok(evidence.every((e) => e.provenance.bm25 && !e.provenance.vector && !e.provenance.rerank));
      assert.deepEqual(degraded, ['semantic search unavailable: keyword results only']);
      assert.equal(seen.rerank.length, 0);
    }
    const none = await retrieve(a.scope, 'session', { voyage: null });
    assert.equal(none.evidence.length, 2);
    assert.equal(none.degraded.length, 1);
  });

  it('keeps the fused order when the rerank fails', async () => {
    const fused = await retrieve(a.scope, 'session', { voyage: fakeVoyage().voyage, mode: 'hybrid' });
    const { evidence, degraded } = await retrieve(a.scope, 'session', { voyage: fakeVoyage({ rerank: true }).voyage });
    assert.deepEqual(evidence, fused.evidence);
    assert.deepEqual(degraded, ['rerank unavailable: results are in fused order']);
  });

  it('does not embed a query when nothing in scope has vectors', async () => {
    const repoId = await createRepo(t, a.workspaceId, 'no-vectors');
    await t.db.insert(t.schema.chunks).values(chunk(repoId, 'plain.ts', 'session', null));
    const scope = await scopeFor(a.userId, a.workspaceId, [repoId]);
    const { voyage, seen } = fakeVoyage();
    const { evidence, degraded } = await retrieve(scope, 'session', { voyage });
    assert.equal(evidence.length, 1);
    assert.equal(seen.embed.length, 0);
    assert.deepEqual(degraded, ['semantic search unavailable: nothing in scope has embeddings']);
  });

  it('still throws a database error', async () => {
    const voyage: Voyage = { embed: async () => [[1, 2]], rerank: async () => [] };
    await assert.rejects(retrieve(a.scope, 'session', { voyage }));
  });

  it('asks a provider that rejects the key only once', async (context) => {
    const fetchMock = context.mock.method(globalThis, 'fetch', async () => new Response('no', { status: 401 }));
    const { evidence, degraded } = await retrieve(a.scope, 'session');
    assert.equal(evidence.length, 2);
    assert.equal(degraded.length, 1);
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it('gives up on a provider that does not answer', async (context) => {
    context.mock.method(globalThis, 'fetch', (_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    // The request timeout timer does not hold the process open by itself.
    const alive = setTimeout(() => {}, 5000);
    const client = new VoyageClient('test', { timeoutMs: 50, retries: 0 });
    await assert.rejects(client.embed(['q'], 'query'), { name: 'TimeoutError' });
    await assert.rejects(client.rerank('q', ['d'], 1), { name: 'TimeoutError' });
    clearTimeout(alive);
  });
});

describe('a rerank reply that cannot be trusted', () => {
  const reply = (...pairs: [number, number][]) => pairs.map(([index, score]) => ({ index, score, document: '' }));
  const replies = {
    empty: reply(),
    short: reply([0, 1], [1, 1]),
    duplicate: reply([0, 1], [0, 1], [1, 1]),
    'out of range': reply([0, 1], [1, 1], [3, 1]),
    fractional: reply([0, 1], [1, 1], [1.5, 1]),
    'without a score': reply([0, 1], [1, 1], [2, NaN]),
  };
  for (const [name, ranked] of Object.entries(replies)) {
    it(`keeps the fused order when it is ${name}`, async () => {
      const voyage: Voyage = { ...fakeVoyage().voyage, rerank: async () => ranked };
      const { evidence, degraded } = await retrieve(a.scope, 'session', { voyage });
      assert.equal(evidence.length, 3);
      assert.ok(evidence.every((e) => !e.provenance.rerank));
      assert.deepEqual(degraded, ['rerank unavailable: results are in fused order']);
    });
  }
});

describe('input', () => {
  it('refuses an unknown mode, naming the valid ones', async () => {
    const empty = await scopeFor(a.userId, a.workspaceId, []);
    for (const scope of [a.scope, empty]) {
      await assert.rejects(
        retrieve(scope, 'session', { mode: 'hybird' as never, voyage: null }),
        /hybird.*bm25, vector, hybrid, full, fts/,
      );
    }
  });

  it('strips NUL bytes from the query', async () => {
    for (const mode of MODES) {
      const { voyage, seen } = fakeVoyage();
      const { evidence } = await retrieve(a.scope, 'ses\0sion\0', { mode, voyage });
      assert.ok(evidence.length > 0, mode);
      assert.ok(!JSON.stringify(seen.embed).includes('\\u0000'), mode);
    }
  });

  it('refuses a scope that resolveScope() did not make', async () => {
    const { readIndexedFile, listIndexedFiles } = await import('@cortex/agent');
    const forged = [
      { ...a.scope } as Scope,
      JSON.parse(JSON.stringify(a.scope)) as Scope,
    ];
    for (const scope of forged) {
      await assert.rejects(retrieve(scope, 'session', { voyage: null }), /resolveScope/);
      await assert.rejects(readIndexedFile(scope, a.repoId, `${a.marker}/session.ts`), /resolveScope/);
      await assert.rejects(listIndexedFiles(scope, a.repoId), /resolveScope/);
    }
  });
});

describe('vector search', () => {
  const PARTIAL = 'semantic search is partial: some chunks have no embedding';

  it('orders equal distances by id', async () => {
    const repoId = await createRepo(t, a.workspaceId, 'ties');
    const [low, high] = [randomUUID(), randomUUID()].sort();
    for (const [id, path] of [[high, 'a.ts'], [low, 'b.ts']]) {
      await t.db.insert(t.schema.chunks).values({ ...chunk(repoId, path, path, vec(1)), id });
    }
    const scope = await scopeFor(a.userId, a.workspaceId, [repoId]);
    const { evidence } = await retrieve(scope, 'q', { mode: 'vector', voyage: fakeVoyage().voyage });
    assert.deepEqual(evidence.map((e) => e.chunkId), [low, high]);
  });

  it('says so when some chunks have no vector', async () => {
    const repoId = await createRepo(t, a.workspaceId, 'partial');
    await t.db.insert(t.schema.chunks).values([
      chunk(repoId, 'done.ts', 'heron done', vec(1)), chunk(repoId, 'todo.ts', 'heron todo', null),
    ]);
    const scope = await scopeFor(a.userId, a.workspaceId, [repoId]);
    for (const mode of ['vector', 'hybrid', 'full'] as const) {
      const { degraded } = await retrieve(scope, 'heron', { mode, voyage: fakeVoyage().voyage });
      assert.deepEqual(degraded, [PARTIAL], mode);
    }
    assert.deepEqual((await retrieve(scope, 'heron', { mode: 'bm25' })).degraded, []);
  });
});

describe('a provider that does not answer', () => {
  const SKIPPED = 'Voyage skipped: it failed to answer less than a minute ago';
  const NO_EMBEDDING = 'semantic search unavailable: keyword results only';
  const NO_RERANK = 'rerank unavailable: results are in fused order';
  const never = () => new Promise<never>(() => {});

  // The skip is module state: a clock that starts near zero leaves nothing behind for other tests.
  let now = 0;
  const fakeClock = (context: TestContext) => {
    now += 1_000_000;
    context.mock.method(Date, 'now', () => now);
  };

  it('gets one time budget for the whole search', async (context) => {
    fakeClock(context);
    const hanging: Voyage = { embed: never, rerank: never };
    const started = performance.now();
    const first = await retrieve(a.scope, 'session', { voyage: hanging, budgetMs: 50 });
    assert.deepEqual(first.degraded, [NO_EMBEDDING]);
    assert.ok(performance.now() - started < 3000);

    now += 61_000;
    const slowEmbed: Voyage = {
      embed: async () => { await new Promise((r) => setTimeout(r, 150)); return [vec(1)]; },
      // Answers within a whole budget, but not within what the embedding left of it.
      rerank: async (_q, documents) => {
        await new Promise((r) => setTimeout(r, 150));
        return documents.map((document, index) => ({ index, document, score: 1 }));
      },
    };
    const second = await retrieve(a.scope, 'session', { voyage: slowEmbed, budgetMs: 250 });
    assert.deepEqual(second.degraded, [NO_RERANK]);
  });

  const failures = {
    'a timeout': () => new DOMException('late', 'TimeoutError'),
    'a network error': () => new TypeError('fetch failed'),
    'a 503': () => new VoyageError('unavailable', 503),
  };
  for (const [name, error] of Object.entries(failures)) {
    for (const stage of ['embed', 'rerank'] as const) {
      it(`is skipped for 60 s after ${name} from ${stage}`, async (context) => {
        fakeClock(context);
        const { voyage, seen } = fakeVoyage();
        await retrieve(a.scope, 'session', { voyage: { ...voyage, [stage]: async () => { throw error(); } } });
        seen.embed.length = seen.rerank.length = 0;

        now += 59_000;
        const skipped = await retrieve(a.scope, 'session', { voyage });
        assert.deepEqual(seen, { embed: [], rerank: [] });
        assert.deepEqual(skipped.degraded, [SKIPPED, NO_EMBEDDING]);
        const keyword = await retrieve(a.scope, 'session', { voyage, mode: 'bm25', rerank: true });
        assert.deepEqual(keyword.degraded, [SKIPPED, NO_RERANK]);

        const patient = await retrieve(a.scope, 'session', { voyage, patient: true });
        assert.deepEqual(patient.degraded, []);
        assert.equal(seen.embed.length, 1);

        now += 2_000;
        assert.deepEqual((await retrieve(a.scope, 'session', { voyage })).degraded, []);
      });
    }
  }

  it('is not skipped after a rate limit or a bad reply', async (context) => {
    fakeClock(context);
    for (const error of [new VoyageError('slow down', 429), new Error('odd reply')]) {
      const { voyage, seen } = fakeVoyage();
      await retrieve(a.scope, 'session', { voyage: { ...voyage, embed: async () => { throw error; } } });
      await retrieve(a.scope, 'session', { voyage });
      assert.equal(seen.embed.length, 1);
    }
  });
});

describe('the source id of a request', () => {
  /** A model that reads one file and then answers. Keeps every request it got. */
  async function modelStub(context: TestContext, filePath: string) {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (part) => { body += part; });
      req.on('end', () => {
        requests.push(body);
        const read = !body.includes('tool_result');
        const block = read
          ? { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { file_path: filePath } }
          : { type: 'text', text: 'done' };
        const message = {
          id: 'msg_test', type: 'message', role: 'assistant', model: 'test', content: [block],
          stop_reason: read ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        };
        if (!(JSON.parse(body) as { stream?: boolean }).stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(message));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        send('message_start', { message: { ...message, content: [], stop_reason: null } });
        send('content_block_start', { index: 0, content_block: read ? { ...block, input: {} } : { type: 'text', text: '' } });
        send('content_block_delta', {
          index: 0,
          delta: read ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: 'done' },
        });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
        send('message_stop', {});
        res.end();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const original = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    context.after(() => {
      process.env.ANTHROPIC_BASE_URL = original;
      server.close();
      server.closeAllConnections();
    });
    return requests;
  }

  for (const path of ['/agent/ask', '/chat/stream']) {
    it(`may be written in capitals in ${path}`, async (context) => {
      const requests = await modelStub(context, `${a.marker}/walrus.ts`);
      const res = await t.app.request(path, {
        method: 'POST', headers: { Cookie: a.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryId: a.repoId.toUpperCase(), question: 'read it' }),
      });
      assert.equal(res.status, 200);
      await res.text();
      assert.equal(requests.length, 2);
      assert.ok(requests[1].includes(`walrus // ${a.marker}`), requests[1].slice(-300));
    });
  }

  it('is queued as stored when an embedding is retried', async () => {
    const repoId = await createRepo(t, a.workspaceId, 'retry', 'failed');
    // Only a finished sync is embedded again; anything else is ingested again.
    await t.db.update(t.schema.repositories)
      .set({ lastSyncedAt: new Date() }).where(t.schema.eq(t.schema.repositories.id, repoId));
    const res = await t.app.request(`/repositories/${repoId.toUpperCase()}/retry-embedding`, {
      method: 'POST', headers: { Cookie: a.cookie },
    });
    assert.equal(res.status, 200);
    const jobs = await t.queue.embedQueue.getJobs(['waiting', 'delayed', 'active']);
    assert.equal(jobs.filter((j) => j.data.repositoryId === repoId).length, 1);
  });
});

describe('index cache', () => {
  const paths = async (scope: Scope, query = 'narwhal') =>
    (await retrieve(scope, query, { mode: 'bm25' })).evidence.map((e) => e.path).sort();

  async function indexed(name: string, ...files: string[]) {
    const repoId = await createRepo(t, a.workspaceId, name);
    const scope = await scopeFor(a.userId, a.workspaceId, [repoId]);
    for (const path of files) await t.db.insert(t.schema.chunks).values(chunk(repoId, path, 'narwhal', null));
    assert.deepEqual(await paths(scope), files);
    return { repoId, scope };
  }
  const where = (repoId: string, path: string) => t.schema.and(
    t.schema.eq(t.schema.chunks.repositoryId, repoId), t.schema.eq(t.schema.chunks.filePath, path));
  // No sync writes a chunk in place, so this word is only found once the index is rebuilt.
  const mark = (repoId: string, path: string) => t.db.update(t.schema.chunks)
    .set({ content: 'narwhal quokka' }).where(where(repoId, path));

  it('survives a sync that changes nothing', async () => {
    const { repoId, scope } = await indexed('unchanged', 'one.ts');
    await mark(repoId, 'one.ts');
    await t.db.update(t.schema.repositories)
      .set({ lastSyncedAt: new Date(), indexedAt: new Date() }).where(t.schema.eq(t.schema.repositories.id, repoId));
    assert.deepEqual(await paths(scope, 'quokka'), []);
  });

  it('is rebuilt after an edit, which replaces chunks', async () => {
    const { repoId, scope } = await indexed('edited', 'one.ts', 'two.ts');
    await t.db.delete(t.schema.chunks).where(where(repoId, 'one.ts'));
    await t.db.insert(t.schema.chunks).values(chunk(repoId, 'one.ts', 'quokka', null));
    assert.deepEqual(await paths(scope, 'quokka'), ['one.ts']);
  });

  it('is rebuilt after a delete', async () => {
    const { repoId, scope } = await indexed('deleted', 'one.ts', 'two.ts');
    await mark(repoId, 'two.ts');
    await t.db.delete(t.schema.chunks).where(where(repoId, 'one.ts'));
    assert.deepEqual(await paths(scope, 'quokka'), ['two.ts']);
  });
});
