import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createScratchDb } from './scratch-db';

let client: typeof import('./client');
let userId: string;
let outsiderId: string;
let workspaceId: string;
let first: string;
let second: string;
let foreign: string;

before(async () => {
  process.env.DATABASE_URL = await createScratchDb(); // read when the client is imported
  client = await import('./client');
  const { db, users, workspaces, workspaceMembers, repositories } = client;
  await migrate(db, { migrationsFolder: resolve(__dirname, '../migrations') });

  async function addUser(label: string) {
    const [user] = await db.insert(users).values({ email: `${label}@test.local` }).returning();
    const [ws] = await db.insert(workspaces).values({ ownerId: user.id, name: label, slug: label }).returning();
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: 'owner' });
    return { userId: user.id, workspaceId: ws.id };
  }
  async function addSource(ws: string, name: string) {
    const [repo] = await db.insert(repositories).values({ workspaceId: ws, name, kind: 'local', embedEnabled: false }).returning();
    return repo.id;
  }

  ({ userId, workspaceId } = await addUser('member'));
  const other = await addUser('outsider');
  outsiderId = other.userId;
  first = await addSource(workspaceId, 'first');
  second = await addSource(workspaceId, 'second');
  foreign = await addSource(other.workspaceId, 'foreign');
});

after(async () => {
  await client.db.$client.end();
});

async function hosted(user: string, sourceIds?: string[]) {
  const scope = await client.resolveScope({ mode: 'hosted', userId: user, workspaceId, sourceIds });
  return scope && { workspaceId: scope.workspaceId, sourceIds: [...scope.sourceIds].sort() };
}

async function local(sourceNames: string[]) {
  const scope = await client.resolveScope({ mode: 'local', workspaceId, sourceNames });
  return scope && { workspaceId: scope.workspaceId, sourceIds: [...scope.sourceIds].sort() };
}

test('a member gets every source of the workspace, or the ones requested', async () => {
  assert.deepEqual(await hosted(userId), { workspaceId, sourceIds: [first, second].sort() });
  assert.deepEqual(await hosted(userId, [second, second]), { workspaceId, sourceIds: [second] });
});

test('a non-member gets nothing', async () => {
  assert.equal(await hosted(outsiderId), null);
  assert.equal(await hosted(outsiderId, [first]), null);
  assert.equal(await hosted(outsiderId, []), null);
});

test('a source outside the workspace is not found, alone or in a mixed list', async () => {
  assert.equal(await hosted(userId, [foreign]), null);
  assert.equal(await hosted(userId, [first, foreign]), null);
  assert.equal(await hosted(userId, ['not-an-id']), null);
});

test('an empty list stays empty instead of widening to every source', async () => {
  assert.deepEqual(await hosted(userId, []), { workspaceId, sourceIds: [] });
  assert.deepEqual(await local([]), { workspaceId, sourceIds: [] });
});

test('local mode resolves configured names inside one workspace', async () => {
  assert.deepEqual(await local(['second']), { workspaceId, sourceIds: [second] });
  assert.equal(await local(['foreign']), null);
  assert.equal(await local(['first', 'unknown']), null);
});

// Type-level: fails `tsc --noEmit` if a hand-made object is ever accepted as a Scope.
type Fields = { workspaceId: string; sourceIds: readonly string[] };
type Accepted<T> = T extends import('./scope').Scope ? true : false;

test('only resolveScope() makes a Scope', () => {
  const literal: Accepted<Fields> = false;
  const spread: Accepted<{ [K in keyof import('./scope').Scope]: import('./scope').Scope[K] }> = false;
  assert.deepEqual([literal, spread], [false, false]);
});

test('local mode also takes ids, inside one workspace only', async () => {
  const byId = async (sourceIds: string[]) =>
    (await client.resolveScope({ mode: 'local', workspaceId, sourceIds }))?.sourceIds ?? null;
  assert.deepEqual(await byId([first]), [first]);
  assert.equal(await byId([foreign]), null);
});
