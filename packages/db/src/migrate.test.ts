import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createScratchDb } from './scratch-db';

const MIGRATIONS = resolve(__dirname, '../migrations');
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function scratch() {
  const sql = postgres(await createScratchDb(), { max: 1, onnotice: () => {} });
  cleanups.push(() => sql.end());
  return { sql, db: drizzle(sql) };
}

/** A copy of the migrations folder whose journal stops before `idx`. */
function migrationsBefore(idx: number) {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-migrations-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const path = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((entry) => entry.idx < idx);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

async function columns(sql: postgres.Sql, table: string) {
  const rows = await sql`select column_name from information_schema.columns where table_name = ${table}`;
  return rows.map((row) => row.column_name as string);
}

test('migrations apply to an empty database', async () => {
  const { sql, db } = await scratch();
  await migrate(db, { migrationsFolder: MIGRATIONS });

  const expected = {
    repositories: ['name', 'kind', 'root_path', 'embed_enabled', 'last_synced_at', 'last_error'],
    documents: ['id', 'repository_id', 'path', 'file_type', 'language', 'content', 'content_hash', 'size', 'mtime_ms', 'source_ref', 'indexed_at'],
    chunks: ['part', 'document_id', 'embed_model', 'embed_hash', 'fts_vector'],
    context_packs: ['id', 'workspace_id', 'strategy', 'task', 'scope', 'config', 'items', 'excluded', 'tokens', 'latency_ms', 'cost_usd', 'degraded', 'verdict', 'created_at'],
    eval_examples: ['golden_anchors'],
  };
  for (const [table, names] of Object.entries(expected)) {
    const actual = await columns(sql, table);
    for (const name of names) assert.ok(actual.includes(name), `${table}.${name} is missing`);
  }
});

test('migration 0008 keeps data written at 0007 and old inserts still work', async () => {
  const { sql, db } = await scratch();
  await migrate(db, { migrationsFolder: migrationsBefore(8) });
  assert.ok(!(await columns(sql, 'repositories')).includes('name'), 'the database should still be at 0007');

  const [user] = await sql`insert into users (email) values ('a@test.local') returning id`;
  const [ws] = await sql`insert into workspaces (owner_id, name, slug) values (${user.id}, 'w', 'w') returning id`;
  const addRepo = (fullName: string) => sql`
    insert into repositories (workspace_id, github_full_name, github_url)
    values (${ws.id}, ${fullName}, ${`https://github.com/${fullName}`}) returning id`;
  const addChunk = (repoId: string, path: string) => sql`
    insert into chunks (repository_id, file_path, file_type, start_line, end_line, content, content_hash)
    values (${repoId}, ${path}, 'code', 1, 2, 'const scope = 1;', 'h')`;
  const addExample = (datasetId: string) => sql`
    insert into eval_examples (dataset_id, question) values (${datasetId}, 'q')`;

  const [repo] = await addRepo('test/one');
  await addChunk(repo.id, 'a.ts');
  const [dataset] = await sql`insert into eval_datasets (repository_id, name) values (${repo.id}, 'd') returning id`;
  await addExample(dataset.id);

  await migrate(db, { migrationsFolder: MIGRATIONS });

  const [migrated] = await sql`select * from repositories where id = ${repo.id}`;
  assert.equal(migrated.name, 'test/one');
  assert.equal(migrated.github_full_name, 'test/one');
  assert.equal(migrated.kind, 'github');
  assert.equal(migrated.embed_enabled, true);
  const [chunk] = await sql`select content, part, document_id, fts_vector from chunks where repository_id = ${repo.id}`;
  assert.equal(chunk.content, 'const scope = 1;');
  assert.equal(chunk.document_id, null);
  assert.equal(chunk.part, 0);
  assert.ok(chunk.fts_vector);
  const [example] = await sql`select question, golden_anchors from eval_examples`;
  assert.deepEqual([example.question, example.golden_anchors], ['q', null]);

  // Old code names none of the new columns, and two such rows must not collide on `name`.
  const [second] = await addRepo('test/two');
  await addRepo('test/three');
  await addChunk(second.id, 'b.ts');
  await addExample(dataset.id);
  const duplicate = await sql`
    insert into repositories (workspace_id, github_full_name, github_url)
    values (${ws.id}, 'test/two', 'https://github.com/test/two')
    on conflict (workspace_id, github_full_name) do nothing returning id`;
  assert.equal(duplicate.length, 0);
  // The old worker skips conflicts without naming an index; a repeated position still counts.
  const repeated = await sql`
    insert into chunks (repository_id, file_path, file_type, start_line, end_line, content, content_hash)
    values (${repo.id}, 'a.ts', 'code', 1, 2, 'again', 'h2') on conflict do nothing returning id`;
  assert.equal(repeated.length, 0);

  // A very long line is stored as several chunks that share a start line.
  const addPart = (part: number) => sql`
    insert into chunks (repository_id, file_path, file_type, start_line, end_line, content, content_hash, part)
    values (${repo.id}, 'a.ts', 'code', 1, 1, 'piece', 'h', ${part})`;
  await addPart(1);
  await assert.rejects(addPart(1), { constraint_name: 'chunks_unique_position' });

  const [inserted] = await sql`select kind, embed_enabled, name from repositories where id = ${second.id}`;
  assert.deepEqual([inserted.kind, inserted.embed_enabled, inserted.name], ['github', true, null]);
});
