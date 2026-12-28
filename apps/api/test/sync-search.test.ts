// Sync and search together: what retrieval caches has to follow what a sync writes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Voyage } from '@cortex/embeddings';
import { startTestApp, createUser, type TestApp } from './setup';

let t: TestApp;
let root: string;

before(async () => {
  t = await startTestApp();
  root = await mkdtemp(join(tmpdir(), 'sync-search-'));
});
after(async () => {
  await t?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const vector = Array.from({ length: 1024 }, () => 1);
const voyage: Voyage = {
  embed: async (texts) => texts.map(() => vector),
  rerank: async (_query, documents, topK) =>
    documents.map((document, index) => ({ index, document, score: 1 })).slice(0, topK),
};

const source = (name: string, word: string) => `export function ${name}() {\n  return '${word}';\n}\n`;

test('search follows edits and deletions, and keeps its index over a sync that changes nothing', async () => {
  const { resolveScope } = await import('@cortex/db');
  const { retrieve, EMBED_MODEL } = await import('@cortex/embeddings');
  const { syncSource } = await import('@cortex/indexer/sync');
  const { readIndexedFile } = await import('@cortex/agent');
  const { db, repositories, chunks, eq, and } = t.schema;

  const user = await createUser(t, 'sync-search');
  const [repo] = await db.insert(repositories)
    .values({ workspaceId: user.workspaceId, name: 'folder', kind: 'local', rootPath: root, embedEnabled: true })
    .returning();
  const scope = await resolveScope({ mode: 'local', workspaceId: user.workspaceId, sourceNames: ['folder'] });
  assert.ok(scope);

  const sync = async () => {
    const result = await syncSource(
      { id: repo.id, root },
      { embedder: { model: EMBED_MODEL, embed: (texts) => voyage.embed(texts) } },
    );
    assert.equal(result.status, 'synced');
    assert.ok(result.status === 'synced' && result.embedError === null);
    return result;
  };
  // Keyword hits only, so that a result means the word is in the index.
  const found = async (word: string) =>
    (await retrieve(scope, word, { mode: 'bm25' })).evidence.map((e) => e.path);

  await writeFile(join(root, 'kept.ts'), source('kept', 'pelican'));
  await writeFile(join(root, 'edited.ts'), source('edited', 'narwhal'));
  await writeFile(join(root, 'dropped.ts'), source('dropped', 'ocelot'));
  await sync();
  assert.deepEqual(await found('narwhal'), ['edited.ts']);
  assert.deepEqual(await found('ocelot'), ['dropped.ts']);

  await writeFile(join(root, 'edited.ts'), source('edited', 'axolotl-now'));
  await sync();
  assert.deepEqual(await found('axolotl'), ['edited.ts']);
  assert.deepEqual(await found('narwhal'), []);
  const both = await retrieve(scope, 'edited', { voyage, topK: 10 });
  assert.deepEqual(both.degraded, []);
  const text = both.evidence.map((e) => e.content).join('\n');
  assert.ok(text.includes('axolotl') && !text.includes('narwhal'), text);

  // No sync writes a chunk in place: the word is in the database, and only a rebuild would index it.
  await db.update(chunks).set({ content: `${source('kept', 'pelican')}// quokka` })
    .where(and(eq(chunks.repositoryId, repo.id), eq(chunks.filePath, 'kept.ts')));
  const third = await sync();
  assert.ok(third.status === 'synced' && third.added + third.updated + third.removed === 0);
  assert.deepEqual(await found('quokka'), []);

  await rm(join(root, 'dropped.ts'));
  await sync();
  assert.deepEqual(await found('ocelot'), []);
  const after = await retrieve(scope, 'dropped', { voyage, topK: 10 });
  assert.ok(after.evidence.every((e) => e.path !== 'dropped.ts'));
  assert.equal(await readIndexedFile(scope, repo.id, 'dropped.ts'), null);
  // The deletion changed the chunk count, so this time the index was rebuilt.
  assert.deepEqual(await found('quokka'), ['kept.ts']);
});

test('no text of a source with embeddings off is ever sent, for embedding or for reranking', async (tc) => {
  const { resolveScope } = await import('@cortex/db');
  const { retrieve, EMBED_MODEL } = await import('@cortex/embeddings');
  const { syncSource, embedSource } = await import('@cortex/indexer/sync');
  const { db, repositories, eq } = t.schema;
  const folder = await mkdtemp(join(tmpdir(), 'embed-off-'));
  tc.after(() => rm(folder, { recursive: true, force: true }));

  // One client for indexing and searching, so that everything that leaves is in one list.
  const seen: string[] = [];
  const client: Voyage = {
    embed: async (texts) => { seen.push(...texts); return voyage.embed(texts); },
    rerank: async (query, documents, topK) => { seen.push(query, ...documents); return voyage.rerank(query, documents, topK); },
  };
  const embedder = { model: EMBED_MODEL, embed: (texts: string[]) => client.embed(texts) };
  const user = await createUser(t, 'embed-off');
  const [repo] = await db.insert(repositories)
    .values({ workspaceId: user.workspaceId, name: 'private-folder', kind: 'local', rootPath: folder, embedEnabled: false })
    .returning();
  const scope = await resolveScope({ mode: 'local', workspaceId: user.workspaceId, sourceNames: ['private-folder'] });
  assert.ok(scope);
  const everything = async () => {
    await syncSource({ id: repo.id, root: folder }, { embedder });
    await embedSource(repo.id, embedder);
    return retrieve(scope, 'pelican', { voyage: client, rerank: true });
  };

  await writeFile(join(folder, 'a.ts'), source('a', 'pelican'));
  assert.equal((await everything()).evidence.length, 1);
  assert.equal(seen.length, 0);

  // On, then off again: the vectors stay, and still nothing of the source leaves.
  await db.update(repositories).set({ embedEnabled: true }).where(eq(repositories.id, repo.id));
  await everything();
  assert.ok(seen.some((text) => text.includes('private-folder > a.ts')));
  await db.update(repositories).set({ embedEnabled: false }).where(eq(repositories.id, repo.id));
  seen.length = 0;
  await writeFile(join(folder, 'b.ts'), source('b', 'pelican'));

  assert.equal((await everything()).evidence.length, 2);
  assert.deepEqual(seen, []);
});
