import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import type { Voyage } from '@cortex/embeddings';
import { voyageCost } from '@cortex/shared/pricing';
import { EMBED_MODEL, RERANK_MODEL } from '@cortex/shared/voyage-models';

let client: typeof import('@cortex/db');
let context: typeof import('./index');
let workspaceId: string;
let otherWorkspaceId: string;
const ids: Record<string, string> = {};

// Words the task does not have: none of them may reach the log.
const SECRETS = ['zebrafinch', 'marmalade', 'quokkaSymbol', 'heliotrope'];
const TASK = 'throttle lantern requests';
const file = (n: number) => [
  `export function quokkaSymbol${n}() {`,
  `  // throttle the lantern requests, zebrafinch marmalade ${n}`,
  `  return 'heliotrope-${n}';`,
  '}',
].join('\n');

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  client = await import('@cortex/db');
  context = await import('./index');
  const { db, users, workspaces, repositories, chunks } = client;
  const [user] = await db.insert(users).values({ email: 'a@test.local' }).returning();
  const [ws, other] = await db.insert(workspaces)
    .values([{ ownerId: user.id, name: 'w', slug: 'w' }, { ownerId: user.id, name: 'o', slug: 'o' }]).returning();
  workspaceId = ws.id;
  otherWorkspaceId = other.id;

  for (const [name, values] of [
    ['alpha', { lastSyncedAt: new Date(Date.now() - 120_000) }],
    ['beta', { lastSyncedAt: new Date(Date.now() - 600_000), lastError: 'ENOENT: no such folder' }],
    ['fresh', {}],
  ] as const) {
    const [repo] = await db.insert(repositories)
      .values({ workspaceId, name, kind: 'local', embedEnabled: false, ...values }).returning();
    ids[name] = repo.id;
  }
  const chunk = (source: string, n: number) => ({
    repositoryId: ids[source], filePath: `src/${source}${n}.ts`, fileType: 'code', symbolName: `quokkaSymbol${n}`,
    startLine: 1, endLine: 4, content: file(n), contentHash: `${source}${n}`,
  });
  await db.insert(chunks).values([chunk('alpha', 1), chunk('alpha', 2), chunk('beta', 3), chunk('beta', 1)]);
});

after(async () => {
  await client.db.$client.end();
});

async function scopeOf(names: string[], workspace = workspaceId) {
  const scope = await client.resolveScope({ mode: 'local', workspaceId: workspace, sourceNames: names });
  assert.ok(scope);
  return scope;
}
const all = () => scopeOf(['alpha', 'beta', 'fresh']);
const row = async (id: string) => (await client.db.$client`select * from context_packs where id = ${id}`)[0];

test('logs every included and excluded chunk, and no file content', async () => {
  const pack = await context.buildPack(await all(), { task: TASK, voyage: null });
  assert.ok(pack.id);
  assert.match(pack.text, new RegExp(`pack: ${pack.id}$`));
  assert.ok(pack.items.length > 0 && pack.excluded.length > 0, 'the fixture has a duplicate');

  const logged = await row(pack.id);
  assert.equal(logged.task, TASK);
  assert.equal(logged.strategy, 'reuse');
  assert.equal(logged.workspace_id, workspaceId);
  assert.equal(logged.tokens, pack.tokens);
  assert.equal(logged.latency_ms, pack.latencyMs);
  assert.equal(logged.cost_usd, 0);
  assert.equal(pack.costUsd, 0);
  assert.equal(logged.verdict, null);
  assert.deepEqual(logged.degraded, pack.degraded);
  assert.equal(logged.config.budgetTokens, 6000);
  assert.deepEqual(logged.config.retrieve, context.REUSE.retrieve);
  assert.deepEqual([...logged.scope.sourceIds].sort(), [ids.alpha, ids.beta, ids.fresh].sort());
  const chunkIds = [...logged.items, ...logged.excluded].flatMap((i: { chunkIds: string[] }) => i.chunkIds);
  const [{ n }] = await client.db.$client`select count(*)::int as n from chunks`;
  assert.equal(new Set(chunkIds).size, n);
  for (const item of [...logged.items, ...logged.excluded]) {
    assert.ok([ids.alpha, ids.beta].includes(item.sourceId));
    assert.ok(item.path && item.startLine && item.endLine && item.reason && item.provenance.length);
  }
  const stored = JSON.stringify(logged);
  for (const secret of SECRETS) assert.doesNotMatch(stored, new RegExp(secret, 'i'));
});

test('says how old the index is, and which projects are stale or never synced', async () => {
  const pack = await context.buildPack(await all(), { task: TASK, voyage: null });
  assert.match(pack.text, /Index checked (59\d|6\d\d) s ago\./);
  assert.match(pack.text, /Note: project "beta": the last sync reported an error/);
  assert.match(pack.text, /Note: project "fresh" has never been synced/);
  assert.doesNotMatch(pack.text, /ENOENT/);
});

test('narrows to named projects, which are then not held to a share', async () => {
  const shared = await context.buildPack(await all(), { task: TASK, voyage: null });
  assert.equal(shared.config.projectShare, 0.4);
  const pack = await context.buildPack(await all(), { task: TASK, projects: ['alpha', 'beta'], voyage: null });
  assert.equal(pack.config.projectShare, null);
  const one = await context.buildPack(await all(), { task: TASK, projects: ['alpha'], voyage: null });
  assert.ok([...one.items, ...one.excluded].every((i) => i.project === 'alpha'));
  assert.deepEqual((await row(one.id!)).scope.sourceIds, [ids.alpha]);
});

test('refuses unknown projects, strategies and budgets, and an empty task', async () => {
  const scope = await all();
  await assert.rejects(
    context.buildPack(scope, { task: TASK, projects: ['alpha', 'gamma'] }),
    /No project named "gamma"\. Known: alpha, beta, fresh/,
  );
  await assert.rejects(context.buildPack(await scopeOf(['alpha']), { task: TASK, projects: ['beta'] }), /Known: alpha$/);
  await assert.rejects(context.buildPack(scope, { task: TASK, strategy: 'bug' }), /Unknown strategy "bug".*reuse/);
  for (const budgetTokens of [999, 1500.5, Number.NaN]) {
    await assert.rejects(context.buildPack(scope, { task: TASK, budgetTokens }), /budgetTokens/);
  }
  await assert.rejects(context.buildPack(scope, { task: '  ' }), /task/);
});

test('a pack with nothing relevant is logged too', async () => {
  const pack = await context.buildPack(await all(), { task: 'xylophone', voyage: null });
  assert.match(pack.text, /Nothing relevant found/);
  assert.ok(pack.id);
});

test('the cost of a search that called Voyage is unknown, not zero', async () => {
  await client.db.$client`update repositories set embed_enabled = true where id = ${ids.alpha}`;
  let calls = 0;
  const voyage: Voyage = {
    embed: async () => { throw new Error('nothing to search by meaning'); },
    rerank: async (_query, documents, topK) => {
      calls++;
      return documents.slice(0, topK).map((document, index) => ({ index, score: 0.9, document }));
    },
  };
  try {
    const pack = await context.buildPack(await all(), { task: TASK, voyage });
    assert.equal(calls, 1);
    assert.equal(pack.costUsd, null);
    // Null, not 0, which would say the search was free.
    assert.equal((await row(pack.id!)).cost_usd, null);
    assert.match(context.renderWhy((await context.findPack(await all(), pack.id!))), /cost unknown/);
  } finally {
    await client.db.$client`update repositories set embed_enabled = false where id = ${ids.alpha}`;
  }
});

test('the cost of a pack is what Voyage counted, and unknown when part of it is missing', async () => {
  const sql = client.db.$client;
  await sql`update repositories set embed_enabled = true where id = ${ids.alpha}`;
  await client.db.update(client.chunks)
    .set({ embedding: Array.from({ length: 1024 }, () => 1), embedModel: EMBED_MODEL })
    .where(client.eq(client.chunks.repositoryId, ids.alpha));
  type Report = Parameters<Voyage['embed']>[2];
  const say = (call: Report, ...tokens: (number | null)[]) => {
    for (const count of tokens) call!.onUsage!({ model: EMBED_MODEL, tokens: count, input: [] });
  };
  /** A search that embeds its query and reranks, reporting what each is told to. */
  const cost = async (embed: (call: Report) => void, rerank: (call: Report) => void) => {
    const pack = await context.buildPack(await all(), {
      task: TASK,
      voyage: {
        embed: async (_texts, _type, call) => { embed(call); return [Array.from({ length: 1024 }, () => 1)]; },
        rerank: async (_query, documents, topK, call) => {
          rerank(call);
          return documents.slice(0, topK).map((document, index) => ({ index, score: 0.9, document }));
        },
      },
    });
    assert.equal((await row(pack.id!)).cost_usd, pack.costUsd);
    return pack.costUsd;
  };
  const reranked = (call: Report) => call!.onUsage!({ model: RERANK_MODEL, tokens: 2_000_000, input: [] });
  try {
    assert.equal(await cost((c) => say(c, 1_000_000), reranked), voyageCost(EMBED_MODEL, 1e6) + voyageCost(RERANK_MODEL, 2e6));
    // Answered without usage.
    assert.equal(await cost((c) => say(c, 1_000_000), () => {}), null);
    // A first attempt that failed, then an answer: the first may have been billed.
    assert.equal(await cost((c) => say(c, null, 1_000_000), reranked), null);
    // No answer at all.
    assert.equal(await cost(() => { throw new Error('down'); }, reranked), null);
  } finally {
    await client.db.update(client.chunks).set({ embedding: null, embedModel: null })
      .where(client.eq(client.chunks.repositoryId, ids.alpha));
    await sql`update repositories set embed_enabled = false where id = ${ids.alpha}`;
  }
});

test('the notes of the search are never the ones that are cut', async () => {
  const added = await client.db.insert(client.repositories)
    .values(Array.from({ length: 9 }, (_, i) => ({ workspaceId, name: `unsynced-${i}`, kind: 'local', embedEnabled: false })))
    .returning();
  try {
    const scope = await scopeOf(['alpha', ...added.map((r) => r.name!)]);
    const pack = await context.buildPack(scope, { task: TASK, voyage: null });
    assert.match(pack.text, /Note: semantic search unavailable/);
    assert.match(pack.text, /Note: \d+ more/);
  } finally {
    for (const { id } of added) await client.db.delete(client.repositories).where(client.eq(client.repositories.id, id));
  }
});

test('a log write that fails leaves a pack without an id', async () => {
  await client.db.$client`alter table context_packs rename to context_packs_away`;
  try {
    const pack = await context.buildPack(await all(), { task: TASK, voyage: null });
    assert.equal(pack.id, undefined);
    assert.ok(pack.items.length > 0);
    assert.doesNotMatch(pack.text, /pack:/);
  } finally {
    await client.db.$client`alter table context_packs_away rename to context_packs`;
  }
});

test('does not log a pack of a project that is removed while it is being made', async () => {
  const sql = client.db.$client;
  const [repo] = await client.db.insert(client.repositories)
    .values({ workspaceId, name: 'doomed', kind: 'local', embedEnabled: false }).returning();
  const scope = await scopeOf(['alpha', 'doomed']);
  const count = async () => (await sql`select count(*)::int as n from context_packs`)[0].n;
  const before_ = await count();

  // A delete that has not committed yet: the log write has to wait for it, then give up.
  const remover = await sql.reserve();
  try {
    await remover`begin`;
    await remover`delete from repositories where id = ${repo.id}`;
    const building = context.buildPack(scope, { task: TASK, voyage: null });
    for (let waited = 0; ; waited += 20) {
      const [{ n }] = await sql`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      if (n > 0) break;
      assert.ok(waited < 5000, 'the log write did not wait for the delete');
      await new Promise((r) => setTimeout(r, 20));
    }
    await remover`commit`;
    const pack = await building;
    assert.equal(pack.id, undefined);
    assert.doesNotMatch(pack.text, /pack:/);
  } finally {
    await remover`rollback`;
    remover.release();
  }
  assert.equal(await count(), before_);
  // Already gone when the write starts.
  assert.equal((await context.buildPack(scope, { task: TASK, voyage: null })).id, undefined);
  assert.equal(await count(), before_);
});

test('finds a pack by a unique prefix, only in its workspace', async () => {
  const scope = await all();
  const insert = (id: string) => client.db.insert(client.contextPacks).values({
    id, workspaceId, strategy: 'reuse', task: 't', scope: {}, config: {}, items: [], excluded: [],
    tokens: 0, latencyMs: 0,
  });
  await insert('abcdef00-0000-4000-8000-000000000001');
  await insert('abcdef00-0000-4000-8000-000000000002');
  const one = 'abcdef00-0000-4000-8000-000000000001';
  assert.equal((await context.findPack(scope, one)).id, one);
  assert.equal((await context.findPack(scope, `${one.toUpperCase().slice(0, -1)}1`)).id, one);
  await assert.rejects(context.findPack(scope, 'abcdef'), /2 packs.*000000000001.*000000000002/s);
  await assert.rejects(context.findPack(scope, 'fffffff0'), /No pack/);
  for (const bad of ['', '%', 'abc_ef', "a'; --"]) await assert.rejects(context.findPack(scope, bad), /No pack/);
  await assert.rejects(context.findPack(await scopeOf([], otherWorkspaceId), one), /No pack/);
  await assert.rejects(context.setVerdict(await scopeOf([], otherWorkspaceId), one, 'good'), /No pack/);
  const forged = { workspaceId, sourceIds: [] } as unknown as typeof scope;
  await assert.rejects(context.findPack(forged, one), /Not a scope/);

  await context.setVerdict(scope, one, 'good');
  assert.equal((await row(one)).verdict, 'good');
  await context.setVerdict(scope, one, 'bad');
  assert.equal((await row(one)).verdict, 'bad');
  await assert.rejects(context.setVerdict(scope, one, 'fine'), /good or bad/);
  assert.equal((await row(one)).verdict, 'bad');
});

test('why explains every item from the row alone, and escapes control characters', async () => {
  const pack = await context.buildPack(await all(), { task: TASK, voyage: null });
  // Chunk ids change after a re-index, and the files may be gone.
  await client.db.$client`update context_packs set
    items = jsonb_set(items, '{0,path}', to_jsonb(${'src/\u001b[31mred\n.ts'}::text)) where id = ${pack.id!}`;
  await client.db.$client`update chunks set id = gen_random_uuid()`;
  const why = context.renderWhy(await context.findPack(await all(), pack.id!.slice(0, 8)));
  assert.doesNotMatch(why, /[\u0000-\u0009\u000b-\u001f]/);
  assert.match(why, /src\/\\u001b\[31mred\\u000a\.ts/);
  assert.ok(why.includes(TASK) && why.includes(pack.id!) && why.includes('reuse'));
  for (const item of pack.items.slice(1)) {
    assert.ok(why.includes(`${item.project}: ${item.path}:${item.startLine}-${item.endLine}`), item.path);
    assert.ok(why.includes(item.reason));
  }
  for (const item of pack.excluded) {
    assert.ok(why.includes(`${item.project}: ${item.path}:${item.startLine}-${item.endLine}`), item.path);
    assert.ok(why.includes(item.detail));
  }
  assert.match(why, new RegExp(`Included \\(${pack.items.length}\\)`));
  assert.match(why, new RegExp(`Excluded \\(${pack.excluded.length}\\)`));
  assert.match(why, /keywords #\d/);
});

test('notes: what the search could not do, then what the caller knows, then the age', async () => {
  const pack = await context.buildPack(await all(), { task: TASK, voyage: null, notes: ['project "alpha" is being indexed now'] });
  const at = (note: RegExp) => pack.degraded.findIndex((line) => note.test(line));
  assert.ok(at(/semantic search unavailable/) >= 0, pack.degraded.join('\n'));
  assert.ok(at(/semantic search unavailable/) < at(/being indexed now/));
  assert.ok(at(/being indexed now/) < at(/never been synced|last sync reported/));
});

test('a file excluded while the rerank runs is not in the answer, however the request ends', async () => {
  const { retrieve } = await import('@cortex/embeddings');
  // Its own project: earlier tests leave the shared ones changed.
  const [repo] = await client.db.insert(client.repositories)
    .values({ workspaceId, name: 'edited', kind: 'local', embedEnabled: true }).returning();
  await client.db.insert(client.chunks).values([1, 2, 3].map((n) => ({
    repositoryId: repo.id, filePath: `src/e${n}.ts`, fileType: 'code', startLine: 1, endLine: 4,
    content: file(n), contentHash: `e${n}`,
  })));
  // What the request does after the exclude lands: it succeeds, it fails, or its retry is refused.
  const endings: Record<string, Voyage['rerank']> = {
    succeeds: async (_query, documents, topK) => documents.slice(0, topK).map((document, index) => ({ index, score: 0.9, document })),
    fails: async () => { throw new Error('Voyage rerank 503'); },
    'is refused at the retry': async (_query, _documents, _topK, call) => {
      await call!.beforeRequest!();
      throw new Error('the retry was not refused');
    },
  };
  const answers: Record<string, unknown> = {};
  for (const [ending, rerank] of Object.entries(endings)) {
    let excluded = false;
    const { evidence } = await retrieve(await scopeOf(['edited']), TASK, {
      mode: 'bm25',
      rerank: true,
      topK: 10,
      // An earlier test left the provider marked as failing.
      patient: true,
      current: () => {
        const gone = excluded;
        return { read: (file) => !gone || file !== 'src/e1.ts', send: () => true };
      },
      voyage: {
        embed: async () => { throw new Error('not a semantic search'); },
        rerank: async (...args) => {
          excluded = true;
          return rerank(...args);
        },
      },
    });

    assert.ok(excluded, `${ending}: nothing was sent`);
    answers[ending] = evidence.map((e) => e.path.slice(4)).sort();
    assert.deepEqual(evidence.map((e) => e.position), evidence.map((_, i) => i + 1), ending);
  }
  const kept = ['e2.ts', 'e3.ts'];
  assert.deepEqual(answers, { succeeds: kept, fails: kept, 'is refused at the retry': kept });
});
