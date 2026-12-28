// The pass that finds work nobody will do, against a real Postgres and real queues.
import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';

let t: typeof import('@cortex/db');
let r: typeof import('./reconcile');
let w: typeof import('./ingest');
let workspaceId: string;

const url = new URL(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6381');
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'tests only use a local Redis');
const connection = { host: url.hostname, port: Number(url.port), db: Number(url.pathname.slice(1)) };

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb();
  t = await import('@cortex/db');
  w = await import('./ingest');
  r = await import('./reconcile');
  const [user] = await t.db.insert(t.users).values({ email: `${randomUUID()}@test.local` }).returning();
  const [ws] = await t.db.insert(t.workspaces).values({ ownerId: user.id, name: 'reconcile', slug: randomUUID() }).returning();
  workspaceId = ws.id;
});
after(async () => { await t?.db.$client.end(); });

const DAY = 86_400_000;
const MARGIN = 600_000;

function queues(tc: TestContext) {
  const pair = [new Queue(`a-${randomUUID()}`, { connection }), new Queue(`b-${randomUUID()}`, { connection })] as const;
  tc.after(async () => {
    for (const queue of pair) {
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
  return pair;
}

/** A repository, and an ingestion row of the given age when one is asked for. */
async function source(
  status: string,
  { statusMessage = 'working' as string | null, row = undefined as number | undefined, kind = 'github', jobId = randomUUID() as string | null } = {},
) {
  const [repo] = await t.db.insert(t.repositories)
    .values({ workspaceId, name: randomUUID(), kind, status, statusMessage }).returning();
  if (row !== undefined) {
    await t.db.insert(t.ingestionJobs).values({
      repositoryId: repo.id, bullJobId: jobId, status: 'running', createdAt: new Date(Date.now() - row),
    });
  }
  const read = async () => {
    const [now] = await t.db.select().from(t.repositories).where(t.eq(t.repositories.id, repo.id));
    const rows = await t.db.select().from(t.ingestionJobs).where(t.eq(t.ingestionJobs.repositoryId, repo.id));
    return { status: now.status, statusMessage: now.statusMessage, lastError: now.lastError, rows: rows.map((x) => x.status) };
  };
  return { id: repo.id, read };
}

/** Two passes in a row, as the timer makes them. */
async function twice(pair: Parameters<typeof r.reconcile>[0]) {
  const seen = await r.reconcile(pair, new Set(), { marginMs: MARGIN });
  await r.reconcile(pair, seen, { marginMs: MARGIN });
}

test('rows left running for months are closed in one pass, numeric ids or none', async (tc) => {
  const legacy = await source('chunking', { row: 90 * DAY, jobId: '17' });
  const nameless = await source('embedding', { row: 90 * DAY, jobId: null });
  const finished = await source('ready', { statusMessage: null, row: 90 * DAY, jobId: '18' });

  await r.reconcile(queues(tc), new Set(), { marginMs: MARGIN });

  const failed = await legacy.read();
  assert.deepEqual([failed.status, failed.rows], ['failed', ['failed']]);
  assert.match(failed.statusMessage!, /stopped before it finished/);
  assert.deepEqual((await nameless.read()).rows, ['failed']);
  const ready = await finished.read();
  assert.deepEqual([ready.status, ready.lastError, ready.rows], ['ready', null, ['failed']]);
});

// The api writes the row, or claims the repository, before it queues the job.
test('nothing is settled between a write and its job', async (tc) => {
  const added = await source('pending', { row: 0 });
  const claimed = await source('embedding');
  const pair = queues(tc);

  await r.reconcile(pair, new Set(), { marginMs: MARGIN });

  assert.deepEqual([(await added.read()).status, (await added.read()).rows], ['pending', ['running']]);
  assert.equal((await claimed.read()).status, 'embedding');
  await twice(pair);
  assert.deepEqual((await added.read()).rows, ['running']);
});

test('an orphan without a row is settled when it is seen twice', async (tc) => {
  const retried = await source('embedding');
  const reembedding = await source('ready');
  const changing = await source('pending', { statusMessage: 'one' });
  const local = await source('pending', { kind: 'local' });
  const pair = queues(tc);

  const seen = await r.reconcile(pair, new Set(), { marginMs: MARGIN });
  await t.db.update(t.repositories).set({ statusMessage: 'two' }).where(t.eq(t.repositories.id, changing.id));
  await r.reconcile(pair, seen, { marginMs: MARGIN });

  assert.equal((await retried.read()).status, 'failed');
  const ready = await reembedding.read();
  assert.deepEqual([ready.status, ready.statusMessage], ['ready', null]);
  assert.match(ready.lastError!, /stopped before it finished/);
  assert.equal((await changing.read()).status, 'pending');
  assert.equal((await local.read()).status, 'pending');
});

test('a repository with a job in either queue is left alone', async (tc) => {
  const pair = queues(tc);
  const [first, second] = pair;
  const active = await source('cloning', { row: DAY });
  const worker = new Worker(first.name, () => new Promise<void>(() => {}), { connection });
  tc.after(() => worker.close(true));
  const started = new Promise((done) => worker.once('active', done));
  await first.add('x', { repositoryId: active.id });
  await started;
  await worker.pause(true);
  const others = await Promise.all([{}, { delay: 60_000 }, { priority: 1 }].map(async (options, i) => {
    const s = await source('embedding', { row: DAY });
    await (i === 1 ? second : first).add('x', { repositoryId: s.id }, options);
    return s;
  }));

  await twice(pair);

  for (const s of [active, ...others]) assert.deepEqual((await s.read()).rows, ['running']);
  assert.equal((await active.read()).status, 'cloning');
});

test('a stale open row does not keep an orphaned embed job from being settled', async (tc) => {
  const s = await source('embedding', { row: 90 * DAY, jobId: '3' });
  await w.settleEmbed({ repositoryId: s.id }, new Error('job stalled more than allowable limit'));
  assert.equal((await s.read()).status, 'embedding');

  await r.reconcile(queues(tc), new Set(), { marginMs: MARGIN });

  assert.deepEqual([(await s.read()).status, (await s.read()).rows], ['failed', ['failed']]);
});

test('two workers at once do what one does', async (tc) => {
  const rowed = await source('chunking', { row: DAY });
  const rowless = await source('ready');
  const pair = queues(tc);
  const seen = await r.reconcile(pair, new Set(), { marginMs: MARGIN });

  await Promise.all([r.reconcile(pair, seen, { marginMs: MARGIN }), r.reconcile(pair, seen, { marginMs: MARGIN })]);

  assert.deepEqual([(await rowed.read()).status, (await rowed.read()).rows], ['failed', ['failed']]);
  assert.deepEqual([(await rowless.read()).status, (await rowless.read()).statusMessage], ['ready', null]);
});

test('a queue that does not answer changes nothing, and the next pass tries again', async () => {
  const s = await source('chunking', { row: DAY });
  let answers = 0;
  const silent = { getJobs: () => { answers++; return new Promise<never>(() => {}); } };
  const warnings: unknown[] = [];
  const log = { warn: (fields: unknown) => warnings.push(fields) } as unknown as Parameters<typeof r.startReconciling>[1]['log'];

  const reconciler = r.startReconciling([silent], { log, intervalMs: 40, deadlineMs: 20 });
  await new Promise((done) => setTimeout(done, 200));
  await reconciler.stop();
  const stoppedAt = answers;
  await new Promise((done) => setTimeout(done, 100));

  assert.ok(stoppedAt > 1, `${stoppedAt} passes`);
  assert.equal(answers, stoppedAt);
  assert.ok(warnings.length > 1);
  assert.deepEqual([(await s.read()).status, (await s.read()).rows], ['chunking', ['running']]);
});

test('a repository that cannot be settled is logged, and the others are settled', async (tc) => {
  await t.db.execute(t.sql`
    create or replace function refuse_poison() returns trigger language plpgsql as
    $$ begin if old.name like 'poison%' then raise exception 'refused'; end if; return new; end $$`);
  await t.db.execute(t.sql`create trigger refuse_poison before update on repositories
    for each row execute function refuse_poison()`);
  tc.after(() => t.db.execute(t.sql`drop trigger refuse_poison on repositories`));
  const make = async (status: string, row?: number) => {
    const [repo] = await t.db.insert(t.repositories)
      .values({ workspaceId, name: `poison-${randomUUID()}`, status, statusMessage: 'working' }).returning();
    if (row !== undefined) {
      await t.db.insert(t.ingestionJobs)
        .values({ repositoryId: repo.id, bullJobId: randomUUID(), createdAt: new Date(Date.now() - row) });
    }
  };
  // The rowed one is the oldest row, so it is handled first.
  await make('chunking', 100 * DAY);
  await make('embedding');
  const rowed = await source('chunking', { row: DAY });
  const rowless = await source('embedding');
  const warnings: unknown[] = [];
  const log = { warn: (fields: unknown) => warnings.push(fields) } as unknown as Parameters<typeof r.startReconciling>[1]['log'];
  const pair = queues(tc);

  const seen = await r.reconcile(pair, new Set(), { marginMs: MARGIN, log });
  await r.reconcile(pair, seen, { marginMs: MARGIN, log });

  assert.equal((await rowed.read()).status, 'failed');
  assert.equal((await rowless.read()).status, 'failed');
  assert.ok(warnings.length >= 2);
});
