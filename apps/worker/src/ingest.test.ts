// The job handlers against a real Postgres, cloning a local repository.
import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Queue, Worker, type Job } from 'bullmq';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import type { Embedder } from '@cortex/indexer/sync';

let t: typeof import('@cortex/db');
let w: typeof import('./ingest');
let workspaceId: string;
let userId: string;

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb();
  t = await import('@cortex/db');
  w = await import('./ingest');
  const [user] = await t.db.insert(t.users).values({ email: `${randomUUID()}@test.local` }).returning();
  userId = user.id;
  const [ws] = await t.db.insert(t.workspaces).values({ ownerId: userId, name: 'worker', slug: randomUUID() }).returning();
  workspaceId = ws.id;
});
after(async () => { await t?.db.$client.end(); });

async function setup(tc: TestContext, url?: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-'));
  tc.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'a.md'), '# A\n\nHello.\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@test.local', 'commit', '-q', '-m', 'x');
  const [repo] = await t.db.insert(t.repositories)
    .values({ workspaceId, name: randomUUID(), githubFullName: randomUUID(), githubUrl: url ?? dir })
    .returning();
  const jobId = randomUUID();
  await t.db.insert(t.ingestionJobs).values({ repositoryId: repo.id, bullJobId: jobId });
  const read = async () => ({
    repo: (await t.db.select().from(t.repositories).where(t.eq(t.repositories.id, repo.id)))[0],
    job: (await t.db.select().from(t.ingestionJobs).where(t.eq(t.ingestionJobs.repositoryId, repo.id)))[0],
  });
  return { dir, id: repo.id, jobId, read };
}

const embedder = (fail = false): Embedder => ({
  model: 'voyage-code-3',
  async embed(texts) {
    if (fail) throw new Error('embedder down');
    return texts.map(() => new Array(1024).fill(1));
  },
});

test('clones, syncs and records the job', async (tc) => {
  const s = await setup(tc);
  const states: string[] = [];

  await w.ingestRepository(
    { repositoryId: s.id, userId },
    { id: s.jobId, finalAttempt: false },
    (status) => { states.push(status); },
    undefined,
    embedder(),
  );

  const { repo, job } = await s.read();
  assert.deepEqual(states, ['cloning', 'chunking', 'embedding', 'ready']);
  assert.deepEqual([repo.status, repo.statusMessage, repo.fileCount, repo.chunkCount, repo.lastError], ['ready', null, 1, 1, null]);
  assert.match(repo.lastSyncedCommitSha!, /^[0-9a-f]{40}$/);
  assert.ok(repo.defaultBranch && repo.indexedAt && repo.lastSyncedAt);
  assert.equal(job.status, 'completed');
  assert.ok(job.startedAt && job.completedAt);
  const [document] = await t.db.select().from(t.documents).where(t.eq(t.documents.repositoryId, s.id));
  assert.equal(document.sourceRef, repo.lastSyncedCommitSha);
});

test('a failure waits for its retry, and the last attempt marks it failed', async (tc) => {
  const s = await setup(tc, path.join(os.tmpdir(), randomUUID()));
  const run = (finalAttempt: boolean) =>
    w.ingestRepository({ repositoryId: s.id }, { id: s.jobId, finalAttempt }, () => {}, undefined, embedder());

  await assert.rejects(run(false));
  let now = await s.read();
  assert.deepEqual([now.repo.status, now.job.status, now.job.completedAt], ['pending', 'queued', null]);
  assert.match(now.repo.statusMessage!, /^Retrying after an error: /);
  assert.ok(now.repo.lastError && now.job.error);

  await assert.rejects(run(true));
  now = await s.read();
  assert.deepEqual([now.repo.status, now.job.status], ['failed', 'failed']);
  assert.ok(now.job.completedAt);
});

test('a failed embedding fails the job, and the embed retry finishes it', async (tc) => {
  const s = await setup(tc);

  await assert.rejects(
    w.ingestRepository({ repositoryId: s.id }, { id: s.jobId, finalAttempt: true }, () => {}, undefined, embedder(true)),
    /embedder down/,
  );
  const failed = (await s.read()).repo;
  assert.equal(failed.status, 'failed');
  // The text is indexed, so what is known about it is recorded.
  assert.deepEqual([failed.fileCount, failed.chunkCount], [1, 1]);
  assert.match(failed.lastSyncedCommitSha!, /^[0-9a-f]{40}$/);
  assert.ok(failed.defaultBranch);

  await w.retryEmbedding(s.id, { finalAttempt: false }, undefined, embedder());

  const { repo } = await s.read();
  assert.deepEqual([repo.status, repo.chunkCount, repo.lastError], ['ready', 1, null]);
});

// What a change of model asks of a repository that is already in use: one embed job.
test('an embed job re-embeds a ready repository once, and it stays ready', async (tc) => {
  const s = await setup(tc);
  await w.ingestRepository({ repositoryId: s.id }, { id: s.jobId, finalAttempt: true }, () => {}, undefined, embedder());
  const statuses: string[] = [];
  let sentTexts = 0;
  const next: Embedder = {
    model: 'next-model',
    async embed(texts) {
      statuses.push((await s.read()).repo.status);
      sentTexts += texts.length;
      return texts.map(() => new Array(1024).fill(1));
    },
  };

  await w.retryEmbedding(s.id, { finalAttempt: false }, undefined, next);
  await w.retryEmbedding(s.id, { finalAttempt: false }, undefined, next);

  assert.equal(sentTexts, 1);
  assert.deepEqual(statuses, ['ready']);
  const { repo } = await s.read();
  assert.deepEqual([repo.status, repo.statusMessage, repo.chunkCount], ['ready', null, 1]);
});

test('an embed job that fails leaves a ready repository ready, with its old vectors', async (tc) => {
  const s = await setup(tc);
  await w.ingestRepository({ repositoryId: s.id }, { id: s.jobId, finalAttempt: true }, () => {}, undefined, embedder());

  for (const finalAttempt of [false, true]) {
    await assert.rejects(
      w.retryEmbedding(s.id, { finalAttempt }, undefined, { ...embedder(true), model: 'next-model' }),
      /embedder down/,
    );
    const { repo } = await s.read();
    assert.deepEqual([repo.status, repo.statusMessage, repo.lastError], ['ready', null, 'embedder down']);
  }

  const [chunk] = await t.db.select().from(t.chunks).where(t.eq(t.chunks.repositoryId, s.id));
  assert.deepEqual([chunk.embedModel, Boolean(chunk.embedding)], ['voyage-code-3', true]);
});

test('a job for a deleted repository does nothing', async () => {
  await w.ingestRepository(
    { repositoryId: randomUUID() }, { id: '1', finalAttempt: true }, () => assert.fail(), undefined, embedder());
});

test('an ingestion that finds the repository locked leaves its status alone', async (tc) => {
  const s = await setup(tc);
  await t.db.update(t.repositories).set({ status: 'embedding', statusMessage: 'other' }).where(t.eq(t.repositories.id, s.id));
  const lock = (await t.tryAdvisoryLock(`cortex:sync:${s.id}`))!;
  tc.after(() => lock.release());

  await assert.rejects(
    w.ingestRepository({ repositoryId: s.id }, { id: s.jobId, finalAttempt: true }, () => assert.fail(), undefined, embedder()),
    w.SyncBusyError,
  );

  const { repo, job } = await s.read();
  assert.deepEqual([repo.status, repo.statusMessage, repo.lastError], ['embedding', 'other', null]);
  assert.deepEqual([job.status, job.completedAt], ['queued', null]);
});

test('an embed retry that finds the repository locked leaves its status alone', async (tc) => {
  const s = await setup(tc);
  await t.db.update(t.repositories).set({ status: 'chunking', statusMessage: 'other' }).where(t.eq(t.repositories.id, s.id));
  const lock = (await t.tryAdvisoryLock(`cortex:sync:${s.id}`))!;
  tc.after(() => lock.release());

  await assert.rejects(w.retryEmbedding(s.id, { finalAttempt: true }, undefined, embedder()), w.SyncBusyError);

  const { repo } = await s.read();
  assert.deepEqual([repo.status, repo.statusMessage], ['chunking', 'other']);
});

// A lock can outlive its worker, so a busy job must wait for it and not use up its attempts.
test('a busy job is postponed until the lock is free, without using an attempt', { timeout: 30_000 }, async (tc) => {
  const url = new URL(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6381');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'tests only use a local Redis');
  const connection = { host: url.hostname, port: Number(url.port), db: Number(url.pathname.slice(1)) };
  const name = `busy-${randomUUID()}`;
  const queue = new Queue(name, { connection });
  let runs = 0;
  const worker = new Worker(name, (job, token) => w.postponeWhenBusy(job, token, async () => {
    if (++runs < 3) throw new w.SyncBusyError();
  }, 20), { connection });
  tc.after(async () => {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });
  const done = new Promise<Job>((resolve, reject) => {
    worker.once('completed', resolve);
    worker.once('failed', (_job, err) => reject(err));
  });

  await queue.add('x', {}, { attempts: 1 });
  const job = await done;

  assert.equal(runs, 3);
  assert.equal(job.attemptsMade, 1);
});

test('an embed retry for a deleted repository ends quietly', async () => {
  const lines: string[] = [];
  const line = (_fields: unknown, message?: string) => { lines.push(message ?? String(_fields)); };
  const log = { info: line, warn: line, error: line } as unknown as Parameters<typeof w.retryEmbedding>[2];

  await w.retryEmbedding(randomUUID(), { finalAttempt: false }, log, embedder(true));

  assert.equal(lines.length, 1);
  assert.match(lines[0], /no longer exists/);
});

// What a failure BullMQ decides by itself leaves behind: the processor never sees the job again.
test('a job BullMQ fails as stalled leaves nothing in progress', { timeout: 30_000 }, async (tc) => {
  const s = await setup(tc);
  await t.db.update(t.repositories).set({ status: 'chunking', statusMessage: 'Walking file tree...' })
    .where(t.eq(t.repositories.id, s.id));
  await t.db.update(t.ingestionJobs).set({ status: 'running' }).where(t.eq(t.ingestionJobs.bullJobId, s.jobId));

  const url = new URL(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6381');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'tests only use a local Redis');
  const connection = { host: url.hostname, port: Number(url.port), db: Number(url.pathname.slice(1)) };
  const name = `stalled-${randomUUID()}`;
  const queue = new Queue(name, { connection });
  // Never finishes and never renews its lock, as a worker that died.
  const worker = new Worker(name, () => new Promise<void>(() => {}), {
    connection, concurrency: 2, lockDuration: 100, stalledInterval: 100, maxStalledCount: 0, skipLockRenewal: true,
  });
  tc.after(async () => {
    await worker.close(true);
    await queue.obliterate({ force: true });
    await queue.close();
  });
  const settled = new Promise<string>((resolve, reject) => {
    w.onFinalFailure(worker, async (job, err) => {
      await w.settleIngestion(job.data, job.id!);
      resolve(err.message);
    }, { error: (_fields: unknown, message: string) => reject(new Error(message)) } as unknown as Parameters<typeof w.onFinalFailure>[2]);
  });

  await queue.add('ingest', { repositoryId: s.id }, { jobId: s.jobId, attempts: 3 });

  assert.match(await settled, /stalled/);
  const { repo, job } = await s.read();
  assert.equal(repo.status, 'failed');
  assert.match(repo.statusMessage!, /stopped before it finished/);
  assert.equal(repo.lastError, repo.statusMessage);
  assert.deepEqual([job.status, job.error], ['failed', repo.statusMessage]);
  assert.ok(job.completedAt);
});

test('a failure with attempts left, or without a job, settles nothing', () => {
  let failed!: (job: unknown, err: Error) => void;
  const worker = { on: (_event: string, listener: typeof failed) => { failed = listener; } };
  w.onFinalFailure(worker as unknown as Worker, async () => assert.fail('not final'), undefined);
  failed(undefined, new Error('x'));
  failed({ id: '1' }, new Error('x'));
});

async function inProgress(tc: TestContext, status: string) {
  const s = await setup(tc);
  await t.db.update(t.repositories).set({ status, statusMessage: 'working' }).where(t.eq(t.repositories.id, s.id));
  await t.db.update(t.ingestionJobs).set({ status: 'running' }).where(t.eq(t.ingestionJobs.bullJobId, s.jobId));
  return s;
}

test('settling leaves a finished job, and a repository a newer job is working on, alone', async (tc) => {
  const done = await inProgress(tc, 'chunking');
  await t.db.update(t.ingestionJobs).set({ status: 'completed' }).where(t.eq(t.ingestionJobs.bullJobId, done.jobId));
  await w.settleIngestion({ repositoryId: done.id }, done.jobId);
  assert.deepEqual([(await done.read()).repo.status, (await done.read()).job.status], ['chunking', 'completed']);

  const ready = await inProgress(tc, 'ready');
  await w.settleIngestion({ repositoryId: ready.id }, ready.jobId);
  assert.deepEqual([(await ready.read()).repo.status, (await ready.read()).repo.lastError], ['ready', null]);

  const older = await inProgress(tc, 'cloning');
  await t.db.insert(t.ingestionJobs)
    .values({ repositoryId: older.id, bullJobId: randomUUID(), createdAt: new Date(Date.now() + 86_400_000) });
  await w.settleIngestion({ repositoryId: older.id }, older.jobId);
  const rows = await t.db.select().from(t.ingestionJobs).where(t.eq(t.ingestionJobs.repositoryId, older.id));
  assert.equal(rows.find((row) => row.bullJobId === older.jobId)!.status, 'failed');
  assert.deepEqual([(await older.read()).repo.status, (await older.read()).repo.statusMessage], ['cloning', 'working']);

  // An embed job has no row: any ingestion still open owns the repository.
  const busy = await inProgress(tc, 'embedding');
  await w.settleEmbed({ repositoryId: busy.id }, new Error('job stalled more than allowable limit'));
  assert.equal((await busy.read()).repo.status, 'embedding');
});

test('a stalled embed retry fails the repository, and a ready one stays ready', async (tc) => {
  const stalled = new Error('job stalled more than allowable limit');
  const retried = await inProgress(tc, 'embedding');
  await t.db.update(t.ingestionJobs).set({ status: 'failed' }).where(t.eq(t.ingestionJobs.repositoryId, retried.id));
  await w.settleEmbed({ repositoryId: retried.id }, stalled);
  const failed = (await retried.read()).repo;
  assert.equal(failed.status, 'failed');
  assert.match(failed.statusMessage!, /stopped before it finished/);

  const ready = await inProgress(tc, 'ready');
  await t.db.update(t.ingestionJobs).set({ status: 'completed' }).where(t.eq(t.ingestionJobs.repositoryId, ready.id));
  await w.settleEmbed({ repositoryId: ready.id }, stalled);
  let { repo } = await ready.read();
  assert.deepEqual([repo.status, repo.statusMessage], ['ready', null]);
  assert.match(repo.lastError!, /stopped before it finished/);

  // A failure the job already recorded keeps its own message.
  await t.db.update(t.repositories).set({ lastError: 'embedder down' }).where(t.eq(t.repositories.id, ready.id));
  await w.settleEmbed({ repositoryId: ready.id }, new Error('embedder down'));
  ({ repo } = await ready.read());
  assert.deepEqual([repo.status, repo.lastError], ['ready', 'embedder down']);
});

// A repository indexed by the previous version: chunks without documents, never synced.
async function legacyReady(tc: TestContext, url?: string) {
  const s = await setup(tc, url);
  await t.db.update(t.repositories).set({ status: 'ready' }).where(t.eq(t.repositories.id, s.id));
  await t.db.insert(t.chunks).values({
    repositoryId: s.id, filePath: 'gone.md', fileType: 'markdown', startLine: 1, endLine: 1,
    content: 'old', contentHash: 'old', embedding: new Array(1024).fill(1),
  });
  const rows = async () => ({
    documents: await t.db.select().from(t.documents).where(t.eq(t.documents.repositoryId, s.id)),
    chunks: await t.db.select().from(t.chunks).where(t.eq(t.chunks.repositoryId, s.id)),
  });
  return { ...s, rows };
}

test('embedding a repository without documents ingests it again, and it stays ready', async (tc) => {
  const s = await legacyReady(tc);
  const seen: string[] = [];
  const watching: Embedder = {
    model: 'voyage-code-3',
    async embed(texts) {
      seen.push((await s.read()).repo.status);
      return texts.map(() => new Array(1024).fill(1));
    },
  };

  await w.retryEmbedding(s.id, { id: '1', finalAttempt: false }, undefined, watching);

  const { repo } = await s.read();
  const { documents, chunks } = await s.rows();
  assert.deepEqual(seen, ['ready']);
  assert.deepEqual([repo.status, repo.statusMessage, repo.fileCount, repo.chunkCount], ['ready', null, 1, 1]);
  assert.ok(repo.lastSyncedAt);
  assert.deepEqual(documents.map((d) => d.path), ['a.md']);
  assert.deepEqual(chunks.map((c) => [c.filePath, c.documentId, Boolean(c.embedding)]), [['a.md', documents[0].id, true]]);
});

test('a failed re-ingestion of a ready repository leaves it ready with its old chunks', async (tc) => {
  const s = await legacyReady(tc, path.join(os.tmpdir(), randomUUID()));

  for (const finalAttempt of [false, true]) {
    await assert.rejects(w.retryEmbedding(s.id, { id: '1', finalAttempt }, undefined, embedder()));
    const { repo } = await s.read();
    assert.deepEqual([repo.status, repo.statusMessage], ['ready', null]);
    assert.ok(repo.lastError);
  }
  assert.deepEqual((await s.rows()).chunks.map((c) => c.filePath), ['gone.md']);
});

async function runningJob(tc: TestContext) {
  const s = await inProgress(tc, 'pending');
  await t.db.update(t.ingestionJobs).set({ status: 'queued' }).where(t.eq(t.ingestionJobs.bullJobId, s.jobId));
  const settle = () => w.settleIngestion({ repositoryId: s.id }, s.jobId);
  return { ...s, settle };
}

// BullMQ can fail a job as stalled while its handler is still running.
test('a handler that fails after its job was settled changes nothing', async (tc) => {
  for (const finalAttempt of [false, true]) {
    const s = await runningJob(tc);
    let settled: Awaited<ReturnType<typeof s.read>>;

    await assert.rejects(w.ingestRepository(
      { repositoryId: s.id }, { id: s.jobId, finalAttempt },
      async (status) => {
        if (status !== 'cloning') return;
        await s.settle();
        settled = await s.read();
      },
      undefined, embedder(true)), /embedder down/);

    const { repo, job } = await s.read();
    // Not lastError: the sync records its own failure there, which leaves "Try again" working.
    assert.deepEqual([repo.status, repo.statusMessage], [settled!.repo.status, settled!.repo.statusMessage]);
    assert.equal(repo.status, 'failed');
    assert.deepEqual([job.status, job.error], ['failed', settled!.job.error]);
  }
});

test('a handler whose job is settled before it starts reopens nothing, locked or not', async (tc) => {
  const s = await runningJob(tc);
  await s.settle();
  const before_ = await s.read();
  const run = () => w.ingestRepository(
    { repositoryId: s.id }, { id: s.jobId, finalAttempt: false }, () => {}, undefined, embedder(true));

  const lock = (await t.tryAdvisoryLock(`cortex:sync:${s.id}`))!;
  await assert.rejects(run(), w.SyncBusyError);
  assert.equal((await s.read()).job.status, 'failed');
  await lock.release();
  await assert.rejects(run(), /embedder down/);

  const { repo, job } = await s.read();
  assert.deepEqual([repo.status, repo.statusMessage], ['failed', before_.repo.statusMessage]);
  assert.deepEqual([job.status, job.startedAt], ['failed', null]);
});

test('a late handler that succeeds still ends in ready', async (tc) => {
  const s = await runningJob(tc);
  await w.ingestRepository({ repositoryId: s.id }, { id: s.jobId, finalAttempt: false },
    async (status) => { if (status === 'cloning') await s.settle(); }, undefined, embedder());

  const { repo, job } = await s.read();
  assert.deepEqual([repo.status, repo.statusMessage, job.status], ['ready', null, 'completed']);
});

test('settling a job of a ready repository clears its leftover status message', async (tc) => {
  const s = await inProgress(tc, 'ready');
  await w.settleIngestion({ repositoryId: s.id }, s.jobId);

  const { repo } = await s.read();
  assert.deepEqual([repo.status, repo.statusMessage], ['ready', null]);
});

// The previous version numbered its rows by the queue, so an id can turn up more than once.
test('settling works when the job id repeats, in other repositories and in the same one', async (tc) => {
  const s = await inProgress(tc, 'chunking');
  const other = await inProgress(tc, 'chunking');
  await t.db.update(t.ingestionJobs).set({ bullJobId: '7' })
    .where(t.inArray(t.ingestionJobs.repositoryId, [s.id, other.id]));
  await t.db.insert(t.ingestionJobs).values({ repositoryId: s.id, bullJobId: '7', status: 'completed' });
  // An older open row, so that the rows are compared by age.
  await t.db.insert(t.ingestionJobs).values({ repositoryId: s.id, bullJobId: '6', createdAt: new Date(Date.now() - 86_400_000) });

  await w.settleIngestion({ repositoryId: s.id }, '7');

  assert.equal((await s.read()).repo.status, 'failed');
  assert.deepEqual([(await other.read()).repo.status, (await other.read()).job.status], ['chunking', 'running']);
});

for (const [status, shown] of [['embedding', true], ['ready', true], ['failed', false]] as const) {
  test(`an embed job ${shown ? 'shows' : 'does not show'} its progress on a repository that is ${status}`, async (tc) => {
    const s = await setup(tc);
    await t.db.update(t.repositories).set({ status, statusMessage: 'before', lastSyncedAt: new Date() })
      .where(t.eq(t.repositories.id, s.id));
    await t.db.insert(t.chunks).values({
      repositoryId: s.id, filePath: 'a.md', fileType: 'markdown', startLine: 1, endLine: 1, content: 'a', contentHash: 'a',
    });
    let seen: string | null = null;

    await assert.rejects(w.retryEmbedding(s.id, { finalAttempt: false }, undefined, {
      model: 'voyage-code-3',
      async embed() {
        seen = (await s.read()).repo.statusMessage;
        throw new Error('embedder down');
      },
    }));

    assert.equal(seen, shown ? 'Embedding chunks: 0/1' : 'before');
  });
}
