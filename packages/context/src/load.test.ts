import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import type { Evidence } from '@cortex/embeddings';

let client: typeof import('@cortex/db');
let loadPackInfo: typeof import('./load').loadPackInfo;
let workspaceId: string;
let local: string;
let cloned: string;
let outside: string;

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  client = await import('@cortex/db');
  ({ loadPackInfo } = await import('./load'));
  const { db, users, workspaces, repositories, documents } = client;
  const [user] = await db.insert(users).values({ email: 'a@test.local' }).returning();
  const [ws] = await db.insert(workspaces).values({ ownerId: user.id, name: 'w', slug: 'w' }).returning();
  workspaceId = ws.id;

  async function source(values: Partial<typeof repositories.$inferInsert>) {
    const [repo] = await db.insert(repositories).values({ workspaceId, ...values }).returning();
    await db.insert(documents).values({
      repositoryId: repo.id, path: 'a.ts', fileType: 'code', content: 'a', contentHash: 'a', size: 1,
      mtimeMs: Date.parse('2026-06-04T23:30:00Z') + 0.5,
    });
    return repo.id;
  }
  local = await source({ name: 'mine', kind: 'local' });
  cloned = await source({ githubFullName: 'test/cloned' });
  outside = await source({ name: 'outside', kind: 'local' });
});

after(async () => {
  await client.db.$client.end();
});

const found = (sourceId: string) => ({ sourceId, path: 'a.ts' }) as Evidence;

test('names the sources of the scope and dates its local files, and nothing outside it', async () => {
  const scope = await client.resolveScope({ mode: 'local', workspaceId, sourceIds: [local, cloned] });
  assert.ok(scope);
  const info = await loadPackInfo(scope, [found(local), found(cloned), found(outside)]);
  assert.deepEqual(
    info.sources.map((s) => s.name).sort(), ['mine', 'test/cloned']);
  assert.deepEqual(info.files, [{ sourceId: local, path: 'a.ts', changed: '2026-06-04' }]);
});

test('refuses a scope that resolveScope() did not make', async () => {
  const forged = { workspaceId, sourceIds: [outside] } as unknown as Parameters<typeof loadPackInfo>[0];
  await assert.rejects(loadPackInfo(forged, []), /Not a scope/);
});
