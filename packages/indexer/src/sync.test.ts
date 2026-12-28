// Incremental sync against a real Postgres.
import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import { packBatches } from '@cortex/shared/voyage-batches';
import type { Embedder } from './sync';

let url: string;
let t: typeof import('@cortex/db');
let s: typeof import('./sync');
let workspaceId: string;

before(async () => {
  url = await createMigratedScratchDb();
  process.env.DATABASE_URL = url;
  t = await import('@cortex/db');
  s = await import('./sync');
  const [user] = await t.db.insert(t.users).values({ email: `${randomUUID()}@test.local` }).returning();
  const [ws] = await t.db.insert(t.workspaces).values({ ownerId: user.id, name: 'sync', slug: randomUUID() }).returning();
  workspaceId = ws.id;
  // Records every row write, so "zero writes" is proven by the database itself.
  await t.db.$client.unsafe(`
    create table write_log (tbl text, op text);
    create function log_write() returns trigger language plpgsql as $$
      begin insert into write_log values (TG_TABLE_NAME, TG_OP); return null; end $$;
    create trigger documents_log after insert or update or delete on documents for each row execute function log_write();
    create trigger chunks_log after insert or update or delete on chunks for each row execute function log_write();
  `);
});
after(async () => { await t?.db.$client.end(); });

// Built at run time so that no key-shaped literal is committed.
const FAKE_KEY = ['sk', 'ant', 'api03', 'a1B2'.repeat(8)].join('-');

const fn = (name: string, body = 'filler') =>
  `export function ${name}() {\n${Array.from({ length: 8 }, (_, i) => `  const v${i} = '${body} ${name} ${i}';`).join('\n')}\n}\n`;

// git's words for a .git that leads nowhere: the first before, the second in newer versions.
const BROKEN_GIT = /fatal: (not a git repository|gitfile does not point to a valid repository)/;

async function write(root: string, files: Record<string, string | Buffer>) {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
}

async function source(t_: TestContext, files: Record<string, string | Buffer>, values: { embedEnabled?: boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-'));
  t_.after(() => fs.rm(root, { recursive: true, force: true }));
  await write(root, files);
  const name = randomUUID();
  const [repo] = await t.db.insert(t.repositories)
    .values({ workspaceId, name, kind: 'local', rootPath: root, ...values })
    .returning();
  return { id: repo.id, root, name };
}

/** What the model is sent for a chunk: `project > path > symbol`, a blank line, the content. */
const sent = (project: string, filePath: string, symbol: string | null, content: string) =>
  `${[project, filePath, symbol].filter(Boolean).join(' > ')}\n\n${content}`;
const sentFor = (project: string, c: { filePath: string; symbolName: string | null; content: string }) =>
  sent(project, c.filePath, c.symbolName, c.content);
const setName = (id: string, name: string) =>
  t.db.update(t.repositories).set({ name }).where(t.eq(t.repositories.id, id));

function fakeEmbedder(model = 'voyage-code-3') {
  const texts: string[] = [];
  const state = { fail: false, gate: undefined as Promise<void> | undefined };
  const embedder: Embedder = {
    model,
    async embed(batch) {
      await state.gate;
      if (state.fail) throw new Error('embedder down');
      texts.push(...batch);
      return batch.map((text) => vector(text));
    },
  };
  return { embedder, texts, state };
}
const vector = (text: string) => {
  const v = new Array(1024).fill(0);
  v[createHash('sha256').update(text).digest().readUInt16BE(0) % 1024] = 1;
  return v;
};

const docs = async (id: string) =>
  (await t.db.select().from(t.documents).where(t.eq(t.documents.repositoryId, id))).sort((a, b) => a.path.localeCompare(b.path));
const chunkRows = async (id: string) =>
  (await t.db.select().from(t.chunks).where(t.eq(t.chunks.repositoryId, id)))
    .sort((a, b) => a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine || a.part - b.part);
const paths = async (id: string) => (await docs(id)).map((d) => d.path);
const repo = async (id: string) =>
  (await t.db.select().from(t.repositories).where(t.eq(t.repositories.id, id)))[0];

const clearLog = () => t.db.$client.unsafe('truncate write_log');
const writes = async () =>
  [...await t.db.$client.unsafe('select tbl, op, count(*)::int as n from write_log group by 1, 2 order by 1, 2')];

async function synced(result: Awaited<ReturnType<typeof s.syncSource>>) {
  assert.equal(result.status, 'synced');
  return result as Extract<typeof result, { status: 'synced' }>;
}

test('add: stores exact text, hashes raw bytes, chunks and embeds', async (tc) => {
  const crlf = fn('one').replace(/\n/g, '\r\n');
  const src = await source(tc, { 'src/a.ts': crlf, 'notes.md': '# Notes\n\nHello.\n', 'blank.md': ' \n\n' });
  const fake = fakeEmbedder();
  const progress: string[] = [];

  const result = await synced(await s.syncSource(src, { embedder: fake.embedder, onProgress: (p) => progress.push(p.stage) }));

  assert.deepEqual([result.added, result.updated, result.removed, result.unchanged], [3, 0, 0, 0]);
  assert.deepEqual([result.fileCount, result.chunkCount, result.embedded, result.embedError], [3, 2, 2, null]);
  const [, notes, a] = await docs(src.id);
  assert.equal(a.content, crlf);
  assert.equal(a.contentHash, createHash('sha256').update(crlf).digest('hex'));
  assert.equal(a.size, Buffer.byteLength(crlf));
  assert.equal(a.language, 'typescript');
  assert.equal(a.sourceRef, null);
  assert.ok(a.mtimeMs);
  assert.equal(notes.path, 'notes.md');
  const chunks = await chunkRows(src.id);
  assert.ok(chunks.every((c) => c.documentId && c.embedding && c.embeddedAt && !c.content.includes('\r')));
  for (const c of chunks) {
    assert.equal(c.embedModel, 'voyage-code-3');
    assert.equal(c.embedHash, createHash('sha256').update(`voyage-code-3\n${sentFor(src.name, c)}`).digest('hex'));
  }
  assert.deepEqual(fake.texts.sort(), chunks.map((c) => sentFor(src.name, c)).sort());
  assert.ok(fake.texts.includes(`${src.name} > src/a.ts > one\n\n${fn('one').trimEnd()}`));
  assert.ok((await repo(src.id)).lastSyncedAt);
  assert.equal((await repo(src.id)).lastError, null);
  assert.ok(progress.includes('files') && progress.includes('embed'));
});

test('unchanged: no writes to documents or chunks, and the file is not read', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one'), 'b.md': '# B\n\ntext\n' });
  const then = new Date('2020-01-01T00:00:00Z');
  await fs.utimes(path.join(src.root, 'a.ts'), then, then);
  const fake = fakeEmbedder();
  await s.syncSource(src, { embedder: fake.embedder });
  const before = (await docs(src.id))[0].content;
  // Same size and mtime, other bytes: only a sync that reads the file could notice.
  await fs.writeFile(path.join(src.root, 'a.ts'), fn('two'));
  await fs.utimes(path.join(src.root, 'a.ts'), then, then);
  fake.texts.length = 0;
  await clearLog();

  const result = await synced(await s.syncSource(src, { embedder: fake.embedder }));

  assert.deepEqual(await writes(), []);
  assert.deepEqual([result.added, result.updated, result.removed, result.unchanged], [0, 0, 0, 2]);
  assert.deepEqual(fake.texts, []);
  assert.equal((await docs(src.id))[0].content, before);
});

test('a new mtime with the same bytes updates the mtime alone', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder });
  const [was] = await docs(src.id);
  const later = new Date(Date.now() + 60_000);
  await fs.utimes(path.join(src.root, 'a.ts'), later, later);
  await clearLog();

  const result = await synced(await s.syncSource(src, { embedder }));

  assert.equal(result.unchanged, 1);
  assert.deepEqual(await writes(), [{ tbl: 'documents', op: 'UPDATE', n: 1 }]);
  const [now] = await docs(src.id);
  assert.notEqual(now.mtimeMs, was.mtimeMs);
  assert.deepEqual({ ...now, mtimeMs: 0 }, { ...was, mtimeMs: 0 });
});

test('edit: replaces that file only and embeds only new text', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one'), 'b.ts': fn('two') });
  const fake = fakeEmbedder();
  await s.syncSource(src, { embedder: fake.embedder });
  const [aDoc, bDoc] = await docs(src.id);
  const bChunk = (await chunkRows(src.id)).find((c) => c.filePath === 'b.ts')!;
  fake.texts.length = 0;
  await write(src.root, { 'a.ts': fn('one', 'changed!') });

  const result = await synced(await s.syncSource(src, { embedder: fake.embedder }));

  assert.deepEqual([result.added, result.updated, result.removed, result.unchanged], [0, 1, 0, 1]);
  assert.deepEqual(fake.texts, [sent(src.name, 'a.ts', 'one', fn('one', 'changed!').trimEnd())]);
  const after = await docs(src.id);
  assert.equal(after[0].id, aDoc.id);
  assert.deepEqual(after[1], bDoc);
  const chunks = await chunkRows(src.id);
  assert.deepEqual(chunks.map((c) => c.content), [fn('one', 'changed!').trimEnd(), fn('two').trimEnd()]);
  assert.equal(chunks[1].id, bChunk.id);
});

test('rename: the path is part of the embedded text, so a moved file is embedded again', async (tc) => {
  const src = await source(tc, { 'old.ts': fn('one') });
  const fake = fakeEmbedder();
  await s.syncSource(src, { embedder: fake.embedder });
  fake.texts.length = 0;
  await fs.rename(path.join(src.root, 'old.ts'), path.join(src.root, 'new.ts'));

  const result = await synced(await s.syncSource(src, { embedder: fake.embedder }));

  assert.deepEqual([result.added, result.removed], [1, 1]);
  assert.deepEqual(await paths(src.id), ['new.ts']);
  const chunks = await chunkRows(src.id);
  assert.deepEqual(chunks.map((c) => c.filePath), ['new.ts']);
  assert.deepEqual(fake.texts, [sent(src.name, 'new.ts', 'one', fn('one').trimEnd())]);
});

test('edit: an unchanged chunk of an edited file keeps its vector', async (tc) => {
  const long = 'x'.repeat(250);
  const src = await source(tc, { 'a.ts': fn('one', long) + fn('two', long) });
  const fake = fakeEmbedder();
  await s.syncSource(src, { embedder: fake.embedder });
  const [was] = await chunkRows(src.id);
  fake.texts.length = 0;
  await write(src.root, { 'a.ts': fn('one', long) + fn('two', 'changed!') });

  await s.syncSource(src, { embedder: fake.embedder });

  const [kept] = await chunkRows(src.id);
  assert.deepEqual([kept.embedding, kept.embedHash], [was.embedding, was.embedHash]);
  assert.equal(fake.texts.length, 1);
  assert.ok(fake.texts[0].includes('changed!') && !fake.texts[0].includes(long));
});

test('delete, exclude, too large, secret and unsupported all leave the index', async (tc) => {
  const src = await source(tc, {
    'keep.ts': fn('keep'), 'gone.ts': fn('gone'), 'big.md': '# big\n', 'secret.ts': fn('secret'),
    'binary.ts': fn('binary'), 'private/x.md': '# x\n', 'emptied.ts': fn('emptied'),
  });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder });
  assert.equal((await paths(src.id)).length, 7);

  await fs.rm(path.join(src.root, 'gone.ts'));
  await write(src.root, {
    'big.md': 'a'.repeat(1024 * 1024 + 1),
    'secret.ts': `${fn('secret')}const key = '${FAKE_KEY}';\n`,
    'binary.ts': 'a\0b',
    'emptied.ts': '',
  });
  const result = await synced(await s.syncSource(src, { embedder, files: { exclude: ['private/**'] } }));

  assert.equal(result.removed, 6);
  assert.deepEqual(await paths(src.id), ['keep.ts']);
  assert.deepEqual([...new Set((await chunkRows(src.id)).map((c) => c.filePath))], ['keep.ts']);
  assert.deepEqual(Object.fromEntries(result.skipped.map((x) => [x.path, x.reason])), {
    'big.md': 'larger than 1 MB',
    'binary.ts': 'binary',
    'private/x.md': 'excluded',
    'secret.ts': 'contains an Anthropic API key',
  });
  assert.ok(!JSON.stringify(await chunkRows(src.id)).includes(FAKE_KEY));
});

test('a missing root or a failed listing changes nothing and records the error', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder });
  const was = await repo(src.id);
  await clearLog();

  await assert.rejects(s.syncSource({ id: src.id, root: path.join(src.root, 'nowhere') }, { embedder }), /ENOENT/);
  assert.match((await repo(src.id)).lastError!, /ENOENT/);
  await write(src.root, { '.git': 'gitdir: ./missing\n' });
  await assert.rejects(s.syncSource(src, { embedder }), BROKEN_GIT);

  assert.deepEqual(await writes(), []);
  assert.deepEqual((await repo(src.id)).lastSyncedAt, was.lastSyncedAt);
});

test('more files than the limit is an error before any write', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one'), 'b.ts': fn('two') });
  await clearLog();
  await assert.rejects(s.syncSource(src, { embedder: fakeEmbedder().embedder, maxFiles: 1 }), /too many files/);
  assert.deepEqual(await writes(), []);
});

// Stops the sync at the chunks of one path, after its document and old chunks changed.
async function trap(body: string) {
  await t.db.$client.unsafe(`
    create or replace function trap() returns trigger language plpgsql as $$ begin ${body}; return new; end $$;
    create trigger chunks_trap before insert on chunks for each row when (new.file_path = 'b.ts') execute function trap();
  `);
  return () => t.db.$client.unsafe('drop trigger chunks_trap on chunks');
}

test('a failure in the middle keeps each file whole, and the next run finishes', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('a'), 'b.ts': fn('b'), 'c.ts': fn('c') });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder });
  const was = await repo(src.id);
  await write(src.root, { 'a.ts': fn('a', 'second'), 'b.ts': fn('b', 'second'), 'c.ts': fn('c', 'second') });
  const release = await trap("raise exception 'boom'");

  const err = await s.syncSource(src, { embedder }).then(() => null, (e: Error) => e);
  await release();

  assert.ok(err);
  assert.equal(err.message, 'boom');
  assert.equal((await repo(src.id)).lastError, 'boom');
  assert.deepEqual((await repo(src.id)).lastSyncedAt, was.lastSyncedAt);
  // a.ts committed; b.ts rolled back as a whole; c.ts was not reached.
  assert.deepEqual((await docs(src.id)).map((d) => d.content), [fn('a', 'second'), fn('b'), fn('c')]);
  assert.deepEqual(
    (await chunkRows(src.id)).map((c) => c.content),
    [fn('a', 'second'), fn('b'), fn('c')].map((x) => x.trimEnd()),
  );

  const result = await synced(await s.syncSource(src, { embedder }));
  assert.equal(result.updated, 2);
  assert.equal((await repo(src.id)).lastError, null);
  assert.deepEqual(
    (await chunkRows(src.id)).map((c) => c.content),
    ['a', 'b', 'c'].map((n) => fn(n, 'second').trimEnd()),
  );
});

test('a killed process releases the lock, and the next run finishes', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('a'), 'b.ts': fn('b') });
  const release = await trap('perform pg_sleep(8)');
  const script = `
    require(${JSON.stringify(path.join(__dirname, 'sync.ts'))})
      .syncSource(${JSON.stringify(src)}, { embedder: { model: 'voyage-code-3', embed: async () => [] } });
  `;
  const child = spawn(process.execPath, ['--require', require.resolve('tsx/cjs'), '-e', script], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'ignore',
  });
  const exited = new Promise((done) => child.once('exit', done));
  tc.after(() => child.kill('SIGKILL'));

  const sleeping = () => t.db.$client.unsafe(
    "select 1 from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'");
  for (let i = 0; (await sleeping()).length === 0; i++) {
    assert.ok(i < 600 && child.exitCode === null, 'the child never reached the trap');
    await new Promise((done) => setTimeout(done, 50));
  }
  const { embedder } = fakeEmbedder();
  assert.deepEqual(await s.syncSource(src, { embedder }), { status: 'busy' });
  child.kill('SIGKILL');
  await exited;
  // The server drops the orphaned transaction once its statement ends.
  await release();

  const result = await synced(await s.syncSource(src, { embedder }));
  assert.equal(result.added, 1);
  assert.deepEqual(await paths(src.id), ['a.ts', 'b.ts']);
  assert.equal((await chunkRows(src.id)).length, 2);
});

test('two syncs at once: one works, the other says it is already running', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const fake = fakeEmbedder();
  let open!: () => void;
  fake.state.gate = new Promise((done) => { open = done; });

  const first = s.syncSource(src, { embedder: fake.embedder });
  const second = s.syncSource(src, { embedder: fake.embedder });
  const loser = await Promise.race([first, second]);
  assert.deepEqual(loser, { status: 'busy' });
  assert.deepEqual(await s.embedSource(src.id, fake.embedder), { status: 'busy' });
  open();
  const results = await Promise.all([first, second]);

  assert.deepEqual(results.map((r) => r.status).sort(), ['busy', 'synced']);
  assert.equal((await chunkRows(src.id)).length, 1);
  assert.equal((await synced(await s.syncSource(src, { embedder: fake.embedder }))).unchanged, 1);
});

test('more syncs than pool connections all finish', { timeout: 60_000 }, async (tc) => {
  const sources = await Promise.all(Array.from({ length: 14 }, (_, i) => source(tc, { 'a.ts': fn(`f${i}`) })));
  const results = await Promise.all(sources.map((src) => s.syncSource(src, { embedder: fakeEmbedder().embedder })));
  assert.ok(results.every((r) => r.status === 'synced'));
});

test('rows written before documents existed are replaced and embedded again', async (tc) => {
  const src = await source(tc, { 'src/a.ts': fn('same'), 'src/b.ts': fn('differs'), 'moved.ts': fn('moved') });
  const legacy = (filePath: string, content: string) => ({
    repositoryId: src.id, filePath, fileType: 'code', startLine: 1, endLine: 10, content, contentHash: 'x',
    embedding: vector('legacy'), embeddedAt: new Date(),
  });
  await t.db.insert(t.chunks).values([
    legacy('src\\a.ts', fn('same').trimEnd()),
    legacy('src\\b.ts', 'what it said before'),
    legacy('elsewhere.ts', fn('moved').trimEnd()),
  ]);
  const fake = fakeEmbedder();

  await s.syncSource(src, { embedder: fake.embedder });

  const chunks = await chunkRows(src.id);
  assert.deepEqual(chunks.map((c) => c.filePath), ['moved.ts', 'src/a.ts', 'src/b.ts']);
  assert.ok(chunks.every((c) => c.documentId && c.embedHash));
  // Their vectors were made from the content alone, which is no longer what is embedded.
  assert.deepEqual(fake.texts.sort(), chunks.map((c) => sentFor(src.name, c)).sort());
  assert.ok(chunks.every((c) => c.embedding));
  await clearLog();
  await s.syncSource(src, { embedder: fake.embedder });
  assert.deepEqual(await writes(), []);
});

test('a legacy vector is not reused for another model', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('same') });
  await t.db.insert(t.chunks).values({
    repositoryId: src.id, filePath: 'a.ts', fileType: 'code', startLine: 1, endLine: 10,
    content: fn('same').trimEnd(), contentHash: 'x', embedding: vector('legacy'), embeddedAt: new Date(),
  });
  const fake = fakeEmbedder('next-model');

  await s.syncSource(src, { embedder: fake.embedder });

  assert.deepEqual(fake.texts, [sent(src.name, 'a.ts', 'same', fn('same').trimEnd())]);
  assert.equal((await chunkRows(src.id))[0].embedModel, 'next-model');
});

test('a failed embedding leaves the text searchable, and the next sync finishes it', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const fake = fakeEmbedder();
  fake.state.fail = true;

  const failed = await synced(await s.syncSource(src, { embedder: fake.embedder }));

  assert.equal(failed.embedError, 'embedder down');
  assert.equal((await repo(src.id)).lastError, 'embedder down');
  assert.ok((await repo(src.id)).lastSyncedAt);
  assert.deepEqual((await chunkRows(src.id)).map((c) => [c.content, c.embedding]), [[fn('one').trimEnd(), null]]);

  fake.state.fail = false;
  const next = await synced(await s.syncSource(src, { embedder: fake.embedder }));

  assert.deepEqual([next.unchanged, next.embedded, next.embedError], [1, 1, null]);
  assert.equal((await repo(src.id)).lastError, null);
  assert.ok((await chunkRows(src.id))[0].embedding);
});

test('an embedder that returns too few vectors is an embed failure', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const result = await synced(await s.syncSource(src, { embedder: { model: 'm', embed: async () => [] } }));
  assert.match(result.embedError!, /0 vectors for 1/);
});

test('embedding disabled sends nothing', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') }, { embedEnabled: false });
  const fake = fakeEmbedder();

  const result = await synced(await s.syncSource(src, { embedder: fake.embedder }));
  assert.deepEqual(await s.embedSource(src.id, fake.embedder), { status: 'embedded', embedded: 0 });

  assert.equal(result.embedded, 0);
  assert.deepEqual(fake.texts, []);
  assert.equal((await chunkRows(src.id))[0].embedding, null);
});

test('another model embeds the chunks of unchanged files again, without writing documents', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one'), 'b.ts': fn('two') });
  await s.syncSource(src, { embedder: fakeEmbedder().embedder });
  const next = fakeEmbedder('next-model');
  await clearLog();

  const result = await synced(await s.syncSource(src, { embedder: next.embedder }));

  assert.deepEqual([result.unchanged, result.embedded], [2, 2]);
  const chunks = await chunkRows(src.id);
  assert.ok(chunks.every((c) => c.embedModel === 'next-model'));
  assert.ok(chunks.every((c) => c.embedHash === s.embedHash('next-model', sentFor(src.name, c))));
  assert.ok((await writes()).every((w) => w.tbl === 'chunks' && w.op === 'UPDATE'));
  next.texts.length = 0;
  await clearLog();
  await s.syncSource(src, { embedder: next.embedder });
  assert.deepEqual([next.texts, await writes()], [[], []]);
});

test('a renamed project: the embed job or a full re-read embeds again, a normal sync does not look', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const fake = fakeEmbedder();
  await s.syncSource(src, { embedder: fake.embedder });
  const under = (project: string) => [sent(project, 'a.ts', 'one', fn('one').trimEnd())];
  fake.texts.length = 0;
  await setName(src.id, 'renamed');

  await s.syncSource(src, { embedder: fake.embedder });
  assert.deepEqual(fake.texts, []);

  assert.deepEqual(await s.embedSource(src.id, fake.embedder), { status: 'embedded', embedded: 1 });
  assert.deepEqual(fake.texts, under('renamed'));

  fake.texts.length = 0;
  await setName(src.id, 'renamed-again');
  await s.syncSource(src, { embedder: fake.embedder, reread: true });
  assert.deepEqual(fake.texts, under('renamed-again'));
});

test('a re-embed that stops half way keeps the old vectors and does not pay twice', async (tc) => {
  // More chunks than one batch holds.
  const files = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`n${i}.md`, `# N${i}\n\ntext ${i}\n`]));
  const src = await source(tc, files);
  await s.syncSource(src, { embedder: fakeEmbedder().embedder });
  const next = fakeEmbedder('next-model');
  // The batches go out at once, in either order: the full one is answered, then the other fails.
  let answered!: () => void;
  const full = new Promise<void>((done) => { answered = done; });
  const stops: Embedder = {
    model: 'next-model',
    async embed(batch) {
      if (batch.length < 128) {
        await full;
        throw new Error('embedder down');
      }
      const vectors = await next.embedder.embed(batch);
      answered();
      return vectors;
    },
  };

  await assert.rejects(s.embedSource(src.id, stops), /embedder down/);

  const half = await chunkRows(src.id);
  assert.ok(half.every((c) => c.embedding));
  assert.equal(half.filter((c) => c.embedModel === 'next-model').length, 128);
  assert.deepEqual(await s.embedSource(src.id, next.embedder), { status: 'embedded', embedded: 2 });
  assert.equal(next.texts.length, 130);
  assert.equal(new Set(next.texts).size, 130);
});

test('switched off: no text is sent by a sync or the retry job, whatever became stale', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const fake = fakeEmbedder();
  await s.syncSource(src, { embedder: fake.embedder });
  fake.texts.length = 0;
  await t.db.update(t.repositories).set({ embedEnabled: false }).where(t.eq(t.repositories.id, src.id));
  await setName(src.id, 'renamed-while-off');
  await write(src.root, { 'b.ts': fn('two') });
  const next = fakeEmbedder('next-model');

  await s.syncSource(src, { embedder: fake.embedder });
  await s.syncSource(src, { embedder: next.embedder });
  assert.deepEqual(await s.embedSource(src.id, next.embedder), { status: 'embedded', embedded: 0 });

  assert.deepEqual([fake.texts, next.texts], [[], []]);
});

test('the header leaves out a missing symbol and reads old backslash paths as the same file', () => {
  const chunk = { content: 'body', filePath: 'src\\a.ts', symbolName: undefined };
  assert.equal(s.embeddingText(chunk, 'proj'), 'proj > src/a.ts\n\nbody');
});

test('a clone records the commit, and syncing it again writes nothing', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder, sourceRef: 'abc123' });
  const [doc] = await docs(src.id);
  assert.deepEqual([doc.sourceRef, doc.mtimeMs], ['abc123', null]);
  // A new clone has new mtimes.
  const later = new Date(Date.now() + 60_000);
  await fs.utimes(path.join(src.root, 'a.ts'), later, later);
  await clearLog();

  await s.syncSource(src, { embedder, sourceRef: 'def456' });

  assert.deepEqual(await writes(), []);
});

test('error messages carry neither file content nor credentials', () => {
  const failed = new Error('Failed query: insert into x\nparams: the whole file', { cause: new Error('disk full') });
  assert.equal(s.safeErrorMessage(failed), 'disk full');
  assert.equal(s.safeErrorMessage(new Error("unable to access 'https://x:tok@github.com/a'")),
    "unable to access 'https://***@github.com/a'");
});

test('a file that cannot be read keeps its last good version', async (tc) => {
  // Progress is reported after 25 files, which leaves one that is listed but not yet read.
  const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`a${i}.md`, `# ${i}\n`]));
  const src = await source(tc, { ...files, 'z.md': '# z\n' });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder });
  await t.db.insert(t.chunks).values({
    repositoryId: src.id, filePath: 'old.md', fileType: 'markdown', startLine: 1, endLine: 1, content: 'x', contentHash: 'x',
  });
  const later = new Date(Date.now() + 60_000);
  await fs.utimes(path.join(src.root, 'z.md'), later, later);

  const result = await synced(await s.syncSource(src, {
    embedder,
    onProgress: (p) => (p.done === 25 ? fs.rm(path.join(src.root, 'z.md')) : undefined),
  }));

  assert.equal(result.removed, 0);
  assert.deepEqual(result.skipped, [{ path: 'z.md', reason: 'unreadable' }]);
  assert.ok((await paths(src.id)).includes('z.md'));
  assert.deepEqual((await chunkRows(src.id)).filter((c) => c.filePath === 'old.md'), []);
});

// Kills the connection that holds the sync lock, as a restarted server or network would.
async function dropLock() {
  const holders = `from pg_locks where locktype = 'advisory' and granted
    and database = (select oid from pg_database where datname = current_database())`;
  await t.db.$client.unsafe(`select pg_terminate_backend(pid) ${holders}`);
  for (let i = 0; (await t.db.$client.unsafe(`select 1 ${holders}`)).length > 0; i++) {
    assert.ok(i < 200, 'the lock was not released');
    await new Promise((done) => setTimeout(done, 25));
  }
}

test('a lock whose connection was dropped does not report itself as held', async () => {
  const lock = (await t.tryAdvisoryLock('dropped'))!;
  assert.equal(await lock.isHeld(), true);
  await dropLock();
  // Also on the second call, when postgres.js has opened a new connection.
  assert.equal(await lock.isHeld(), false);
  assert.equal(await lock.isHeld(), false);
  await lock.release();
});

test('a sync that loses its lock deletes nothing, not even what the next sync rewrote', async (tc) => {
  const src = await source(tc, { 'keep.ts': fn('keep'), 'gone.ts': fn('gone') });
  const other = await source(tc, { 'keep.ts': fn('keep'), 'gone.ts': fn('rewritten') });
  const { embedder } = fakeEmbedder();
  await s.syncSource(src, { embedder });
  await fs.rm(path.join(src.root, 'gone.ts'));

  await assert.rejects(s.syncSource(src, {
    embedder,
    // Runs after the last file and before the deletions.
    onProgress: async (p) => {
      if (p.stage !== 'files') return;
      await dropLock();
      await synced(await s.syncSource({ id: src.id, root: other.root }, { embedder }));
    },
  }), /lock was lost/);

  assert.deepEqual((await docs(src.id)).map((d) => d.content), [fn('rewritten'), fn('keep')]);
  assert.match((await repo(src.id)).lastError!, /lock was lost/);
});

test('a sync that loses its lock while embedding stores no vector', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one') });
  const fake = fakeEmbedder();
  const embedder: Embedder = { model: fake.embedder.model, embed: async (texts) => {
    await dropLock();
    return fake.embedder.embed(texts);
  } };

  const result = await synced(await s.syncSource(src, { embedder }));

  assert.match(result.embedError!, /lock was lost/);
  assert.equal((await chunkRows(src.id))[0].embedding, null);
  await assert.rejects(s.embedSource(src.id, embedder), /lock was lost/);
});

test('a full re-read rewrites files that did not change', async (t_) => {
  const { id, root } = await source(t_, { 'a.ts': fn('alpha'), 'b.ts': fn('beta') });
  const { embedder, texts } = fakeEmbedder();
  await s.syncSource({ id, root }, { embedder });
  const before = await docs(id);
  texts.length = 0;

  const result = await s.syncSource({ id, root }, { embedder, reread: true });

  assert.equal(result.status, 'synced');
  assert.ok(result.status === 'synced');
  assert.deepEqual([result.added, result.updated, result.removed, result.unchanged], [0, 2, 0, 0]);
  assert.deepEqual((await docs(id)).map((d) => d.id), before.map((d) => d.id));
  // The same text keeps its vector.
  assert.deepEqual(texts, []);
});

/** A source whose chunks are stored without vectors, as many and as large as asked. */
async function bare(tc: TestContext, count: number, length: number) {
  const src = await source(tc, {});
  await t.db.insert(t.chunks).values(Array.from({ length: count }, (_, i) => ({
    repositoryId: src.id, filePath: `${i}.ts`, fileType: 'code', startLine: 1, endLine: 1,
    content: 'x'.repeat(length), contentHash: 'x',
  })));
  return src;
}
const switchOff = (id: string) =>
  t.db.update(t.repositories).set({ embedEnabled: false }).where(t.eq(t.repositories.id, id));

test('switched off during a run: no further batch is sent, and what was paid for is stored', async (tc) => {
  const src = await bare(tc, 500, 10);
  let calls = 0;
  let open!: () => void;
  const allStarted = new Promise<void>((done) => { open = done; });
  const embedder: Embedder = {
    model: 'm',
    // Three batches go out at once; they are answered after the switch.
    async embed(texts) {
      if (++calls === 3) {
        await switchOff(src.id);
        open();
      }
      await allStarted;
      return texts.map(vector);
    },
  };

  assert.deepEqual(await s.embedSource(src.id, embedder), { status: 'embedded', embedded: 384 });

  assert.equal(calls, 3);
  assert.equal((await chunkRows(src.id)).filter((c) => c.embedding).length, 384);
  assert.equal((await repo(src.id)).lastError, null);
});

test('the embedder is handed a check that refuses once switched off', async (tc) => {
  const src = await bare(tc, 1, 10);
  const sentTexts: string[] = [];
  const embedder: Embedder = {
    model: 'm',
    // As a client does before a retry, or before each half of a split batch.
    async embed(texts, confirm) {
      await confirm!();
      await switchOff(src.id);
      await confirm!();
      sentTexts.push(...texts);
      return texts.map(vector);
    },
  };

  assert.deepEqual(await s.embedSource(src.id, embedder), { status: 'embedded', embedded: 0 });

  assert.deepEqual(sentTexts, []);
});

test('a batch of large chunks is one request, not several', async (tc) => {
  const src = await bare(tc, 150, 4000);
  const fake = fakeEmbedder('m');
  const sizes: number[] = [];

  await s.embedSource(src.id, { model: 'm', embed: (texts) => (sizes.push(texts.length), fake.embedder.embed(texts)) });

  assert.equal(sizes.reduce((a, b) => a + b), 150);
  assert.ok(sizes.every((size) => packBatches(fake.texts.slice(0, size)).length === 1), String(sizes));
});

test('what a sync was run for is recorded with its success, and dropped when another one starts', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('a') });
  const fake = fakeEmbedder();
  await synced(await s.syncSource(src, { embedder: fake.embedder, syncedAs: 'config:one' }));
  assert.equal((await repo(src.id)).syncedConfig, 'config:one');
  // A commit is what that column holds, for the web API.
  assert.equal((await repo(src.id)).lastSyncedCommitSha, null);

  const missing = { ...src, root: path.join(src.root, 'no-such-folder') };
  await assert.rejects(s.syncSource(missing, { embedder: fake.embedder, syncedAs: 'config:two' }));

  // The first config again must not pass for synced: the other sync may have written rows.
  // Empty, not null: null is a source that no config was ever recorded for.
  assert.equal((await repo(src.id)).syncedConfig, '');
});

test('a file that is not allowed any more is not sent, not even by a retry', async (tc) => {
  const src = await source(tc, { 'keep.ts': fn('keep'), 'private.ts': fn('private') }, { embedEnabled: true });
  const fake = fakeEmbedder();
  await synced(await s.syncSource(src, {
    embedder: fake.embedder,
    allowed: () => (file) => file !== 'private.ts',
  }));
  assert.equal(fake.texts.length, 1);
  assert.match(fake.texts[0], /keep\.ts/);

  // Narrowed while a request is in flight: the next request for the same texts is refused.
  const other = await source(tc, { 'a.ts': fn('a') }, { embedEnabled: true });
  let open = true;
  let asked = 0;
  await synced(await s.syncSource(other, {
    allowed: () => () => open,
    embedder: {
      model: 'voyage-code-3',
      async embed(_texts, confirm) {
        open = false;
        await confirm!();
        asked++;
        return [];
      },
    },
  }));
  assert.equal(asked, 0);
});

test('a sync for unembedded chunks only leaves vectors of another model alone', async (tc) => {
  const src = await source(tc, { 'old.ts': fn('old'), 'changed.ts': fn('changed') }, { embedEnabled: true });
  await synced(await s.syncSource(src, { embedder: fakeEmbedder().embedder }));

  await write(src.root, { 'changed.ts': fn('changed', 'other') });
  const newer = fakeEmbedder('voyage-code-4');
  await synced(await s.syncSource(src, { embedder: newer.embedder, onlyUnembedded: true }));

  assert.equal(newer.texts.length, 1);
  assert.match(newer.texts[0], /changed\.ts/);
  await synced(await s.syncSource(src, { embedder: newer.embedder }));
  assert.equal(newer.texts.length, 2);
});

test('another config: a file that cannot be read loses the text of the earlier one', async (tc) => {
  // Progress is reported after 25 files, which leaves one that is listed but not yet read.
  const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`a${i}.md`, `# ${i}\n`]));
  const before_ = await source(tc, { ...files, 'z.md': '# the earlier root\n' });
  const { embedder } = fakeEmbedder();
  await synced(await s.syncSource(before_, { embedder, syncedAs: 'config:one' }));
  const moved = await source(tc, { ...files, 'z.md': '# the new root\n' });

  const result = await synced(await s.syncSource({ id: before_.id, root: moved.root }, {
    embedder,
    syncedAs: 'config:two',
    onProgress: (p) => (p.done === 25 ? fs.rm(path.join(moved.root, 'z.md')) : undefined),
  }));

  assert.deepEqual(result.skipped, [{ path: 'z.md', reason: 'unreadable' }]);
  assert.equal(result.removed, 1);
  assert.ok(!(await paths(before_.id)).includes('z.md'));
  assert.deepEqual((await chunkRows(before_.id)).filter((c) => c.filePath === 'z.md'), []);
});

test('another config: the same path, size and mtime does not pass for unchanged', async (tc) => {
  const before_ = await source(tc, { 'f.md': '# aaaa\n' });
  const moved = await source(tc, { 'f.md': '# bbbb\n' });
  const at = new Date('2026-01-01T00:00:00Z');
  for (const root of [before_.root, moved.root]) await fs.utimes(path.join(root, 'f.md'), at, at);
  const { embedder } = fakeEmbedder();
  await synced(await s.syncSource(before_, { embedder, syncedAs: 'config:one' }));

  const result = await synced(await s.syncSource({ id: before_.id, root: moved.root }, { embedder, syncedAs: 'config:two' }));

  assert.equal(result.updated, 1);
  assert.equal((await docs(before_.id))[0].content, '# bbbb\n');
});

test('a file type that an existing index lacks is added by the next sync, without any change on disk', async (tc) => {
  const src = await source(tc, { 'a.ts': fn('one'), 'db/0001.sql': '-- why\nCREATE TABLE a (id int);\n' });
  execFileSync('git', ['init', '-q'], { cwd: src.root });
  execFileSync('git', ['add', '-A'], { cwd: src.root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@test.local', 'commit', '-qm', 'all'], { cwd: src.root });
  const { embedder } = fakeEmbedder();
  // The index as a version without SQL support left it.
  await s.syncSource(src, { embedder, files: { exclude: ['**/*.sql'] } });
  assert.deepEqual(await paths(src.id), ['a.ts']);

  const result = await synced(await s.syncSource(src, { embedder }));

  assert.deepEqual([result.added, result.updated, result.removed, result.unchanged], [1, 0, 0, 1]);
  assert.deepEqual(await paths(src.id), ['a.ts', 'db/0001.sql']);
  assert.equal((await docs(src.id))[1].language, 'sql');
});
