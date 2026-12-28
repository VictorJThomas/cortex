// What adding a repository stores and queues, and what retry-embedding does.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EMBED_MODEL } from '@cortex/shared/voyage-models';
import { startTestApp, createUser, createRepo, type TestApp } from './setup';

let t: TestApp;

before(async () => { t = await startTestApp(); });
after(async () => { await t?.close(); });

const post = (path: string, cookie: string, body?: object) => t.app.request(path, {
  method: 'POST',
  headers: { Cookie: cookie, 'Content-Type': 'application/json' },
  body: body && JSON.stringify(body),
});
const jobsOf = async (queue: TestApp['queue']['ingestionQueue' | 'embedQueue'], repositoryId: string) =>
  (await queue.getJobs(['waiting', 'delayed', 'active'])).filter((job) => job.data.repositoryId === repositoryId);

describe('POST /repositories', () => {
  it('names the source and queues ids only', async () => {
    const user = await createUser(t, 'adder');
    const token = `secret-token-${user.id}`;
    await t.db.insert(t.schema.accounts)
      .values({ userId: user.id, type: 'oauth', provider: 'github', providerAccountId: user.id, access_token: token });

    const res = await post('/repositories', user.cookie, { githubUrl: 'https://github.com/test/named' });

    assert.equal(res.status, 201);
    const { repository } = await res.json() as { repository: { id: string; name: string } };
    assert.equal(repository.name, 'test/named');
    const [job] = await jobsOf(t.queue.ingestionQueue, repository.id);
    assert.deepEqual(job.data, { repositoryId: repository.id, userId: user.id });
    assert.ok(!JSON.stringify(job.toJSON()).includes(token));
    assert.equal(job.opts.attempts, 3);
    const [row] = await t.db.select().from(t.schema.ingestionJobs)
      .where(t.schema.eq(t.schema.ingestionJobs.repositoryId, repository.id));
    assert.equal(row.bullJobId, job.id);
    await job.remove();
  });
});

describe('POST /repositories/:id/retry-embedding', () => {
  // A failed repository, with or without text, and whether its last sync finished.
  async function failed({ chunks = false, synced = false } = {}) {
    const user = await createUser(t, 'retrier');
    const id = await createRepo(t, user.workspaceId, 'broken', 'failed');
    await t.db.update(t.schema.repositories)
      .set({ statusMessage: 'boom', lastError: 'boom', lastSyncedAt: synced ? new Date() : null })
      .where(t.schema.eq(t.schema.repositories.id, id));
    if (chunks) {
      await t.db.insert(t.schema.chunks).values({
        repositoryId: id, filePath: 'a.ts', fileType: 'code', startLine: 1, endLine: 1, content: 'a', contentHash: 'a',
      });
    }
    const retry = (cookie = user.cookie) => post(`/repositories/${id}/retry-embedding`, cookie);
    const state = async () => {
      const [repo] = await t.db.select().from(t.schema.repositories).where(t.schema.eq(t.schema.repositories.id, id));
      const rows = await t.db.select().from(t.schema.ingestionJobs)
        .where(t.schema.eq(t.schema.ingestionJobs.repositoryId, id));
      const ingest = await jobsOf(t.queue.ingestionQueue, id);
      const embed = await jobsOf(t.queue.embedQueue, id);
      return { repo, rows, ingest, embed };
    };
    return { id, userId: user.id, retry, state };
  }
  const drop = async (jobs: { remove(): Promise<void> }[]) => { for (const job of jobs) await job.remove(); };

  async function assertReingests(r: Awaited<ReturnType<typeof failed>>) {
    const res = await r.retry();

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const { repo, rows, ingest, embed } = await r.state();
    assert.deepEqual([repo.status, repo.statusMessage, repo.lastError], ['pending', null, null]);
    assert.deepEqual(ingest.map((j) => j.data), [{ repositoryId: r.id, userId: r.userId }]);
    assert.deepEqual(rows.map((row) => [row.bullJobId, row.status]), [[ingest[0].id, 'queued']]);
    assert.deepEqual(embed, []);
    await drop(ingest);
  }

  it('ingests again when nothing was stored', async () => {
    await assertReingests(await failed());
  });

  it('ingests again when only part of the text was stored', async () => {
    await assertReingests(await failed({ chunks: true }));
  });

  it('only embeds again when the text index is complete', async () => {
    const r = await failed({ chunks: true, synced: true });

    const res = await r.retry();

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const { repo, rows, ingest, embed } = await r.state();
    assert.equal(repo.status, 'embedding');
    assert.deepEqual(embed.map((j) => j.data), [{ repositoryId: r.id }]);
    assert.deepEqual([rows, ingest], [[], []]);
    await drop(embed);
  });

  it('queues one job for two clicks, and refuses one that is not failed', async () => {
    const r = await failed();

    const statuses = (await Promise.all([r.retry(), r.retry()])).map((res) => res.status);

    assert.deepEqual(statuses.sort(), [200, 409]);
    assert.equal((await r.retry()).status, 409);
    const { rows, ingest, embed } = await r.state();
    assert.deepEqual([rows.length, ingest.length, embed.length], [1, 1, 0]);
    await drop(ingest);
  });

  it('is not found for someone outside the workspace', async () => {
    const r = await failed();
    const stranger = await createUser(t, 'stranger');

    assert.equal((await r.retry(stranger.cookie)).status, 404);

    const { repo, rows, ingest, embed } = await r.state();
    assert.equal(repo.status, 'failed');
    assert.deepEqual([rows, ingest, embed], [[], [], []]);
  });
});

describe('POST /repositories/:id/retry-embedding on a ready repository', () => {
  const vector = Array.from({ length: 1024 }, () => 1);

  /** One chunk per entry: the model of its vector, or null for no vector. */
  async function ready(models: (string | null)[], embedEnabled = true) {
    const user = await createUser(t, 'mover');
    const id = await createRepo(t, user.workspaceId, 'in-use');
    await t.db.update(t.schema.repositories)
      .set({ embedEnabled, lastSyncedAt: new Date(), lastError: 'embedder down' })
      .where(t.schema.eq(t.schema.repositories.id, id));
    await t.db.insert(t.schema.chunks).values(models.map((model, i) => ({
      repositoryId: id, filePath: `${i}.ts`, fileType: 'code', startLine: 1, endLine: 1, content: 'a', contentHash: 'a',
      embedding: model ? vector : null, embedModel: model,
    })));
    const retry = () => post(`/repositories/${id}/retry-embedding`, user.cookie);
    const read = async (path: string) =>
      (await t.app.request(`/repositories/${id}${path}`, { headers: { Cookie: user.cookie } })).json();
    const what = async () => {
      const { repository } = await read('') as { repository: Record<string, unknown> };
      const status = await read('/status') as Record<string, unknown>;
      return { repository, status };
    };
    return { id, retry, what };
  }

  for (const [label, models] of [
    ['a vector of another model', [EMBED_MODEL, 'voyage-code-3']],
    ['a chunk without a vector', [EMBED_MODEL, null]],
  ] as const) {
    it(`queues one job for ${label}, however often it is clicked, and stays ready`, async () => {
      const r = await ready([...models]);
      const before_ = await r.what();
      assert.equal(before_.repository.canReembed, true);
      assert.deepEqual([before_.repository.embedEnabled, before_.status.embedEnabled], [true, true]);
      assert.deepEqual(
        [before_.status.canReembed, before_.status.lastError, before_.status.status], [true, 'embedder down', 'ready']);

      const clicks = await Promise.all([r.retry(), r.retry()]);
      const again = await r.retry();

      assert.deepEqual([...clicks, again].map((res) => res.status), [200, 200, 200]);
      const jobs = await jobsOf(t.queue.embedQueue, r.id);
      assert.deepEqual(jobs.map((j) => j.data), [{ repositoryId: r.id }]);
      assert.equal((await r.what()).status.status, 'ready');

      // A job that is gone does not stand in the way of the next one.
      await jobs[0].remove();
      assert.equal((await r.retry()).status, 200);
      const next = await jobsOf(t.queue.embedQueue, r.id);
      assert.equal(next.length, 1);
      await next[0].remove();
    });
  }

  for (const [label, models, enabled, message] of [
    ['every vector is current', [EMBED_MODEL], true, /nothing to embed/i],
    ['embeddings are turned off', ['voyage-code-3'], false, /turned off/i],
  ] as const) {
    it(`refuses when ${label}`, async () => {
      const r = await ready([...models], enabled);

      const res = await r.retry();

      assert.equal(res.status, 409);
      assert.match((await res.json() as { error: string }).error, message);
      const { repository, status } = await r.what();
      assert.deepEqual([repository.canReembed, status.canReembed, status.status], [false, false, 'ready']);
      assert.deepEqual([repository.embedEnabled, status.embedEnabled], [enabled, enabled]);
      assert.deepEqual(await jobsOf(t.queue.embedQueue, r.id), []);
    });
  }
});

describe('the embed job of a ready repository', () => {
  for (const synced of [false, true]) {
    it(`${synced ? 'carries no user when it was synced' : 'carries the user who asked when it never was'}`, async () => {
      const user = await createUser(t, 'mover');
      const id = await createRepo(t, user.workspaceId, 'in-use');
      await t.db.update(t.schema.repositories).set({ lastSyncedAt: synced ? new Date() : null })
        .where(t.schema.eq(t.schema.repositories.id, id));
      await t.db.insert(t.schema.chunks).values({
        repositoryId: id, filePath: 'a.ts', fileType: 'code', startLine: 1, endLine: 1, content: 'a', contentHash: 'a',
      });

      assert.equal((await post(`/repositories/${id}/retry-embedding`, user.cookie)).status, 200);

      const jobs = await jobsOf(t.queue.embedQueue, id);
      assert.deepEqual(jobs.map((j) => j.data), [{ repositoryId: id, ...(!synced && { userId: user.id }) }]);
      await jobs[0].remove();
    });
  }
});
