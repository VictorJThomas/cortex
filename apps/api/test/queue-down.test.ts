// Adding a repository and retrying one while Redis cannot be reached.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { TestApp } from './setup';

const target = new URL(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6381');
const sockets = new Set<Socket>();
const proxy = createServer((client) => {
  const upstream = connect(Number(target.port), target.hostname);
  for (const socket of [client, upstream]) {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
  }
  client.pipe(upstream).pipe(client);
});
let port = 0;
const up = () => new Promise<void>((done) => proxy.listen(port, '127.0.0.1', done));
const down = () => {
  proxy.close();
  for (const socket of sockets) socket.destroy();
};

let t: TestApp;
let fixtures: typeof import('./setup');

before(async () => {
  await up();
  port = (proxy.address() as AddressInfo).port;
  process.env.TEST_REDIS_URL = `redis://127.0.0.1:${port}${target.pathname}`;
  fixtures = await import('./setup');
  t = await fixtures.startTestApp();
  await t.queue.ingestionQueue.waitUntilReady();
  await t.queue.embedQueue.waitUntilReady();
});
after(async () => {
  if (!proxy.listening) await up();
  await t?.close();
  down();
});

const post = (path: string, cookie: string, body?: object) => t.app.request(path, {
  method: 'POST',
  headers: { Cookie: cookie, 'Content-Type': 'application/json' },
  body: body && JSON.stringify(body),
});
const rows = (workspaceId: string) => t.db.select().from(t.schema.repositories)
  .where(t.schema.eq(t.schema.repositories.workspaceId, workspaceId));
const unavailable = async (res: Response) => {
  assert.equal(res.status, 503);
  assert.match((await res.json() as { error: string }).error, /unavailable.*try again/i);
};

describe('while Redis is down', () => {
  it('refuses a new repository and a retry, and changes nothing', { timeout: 30_000 }, async () => {
    const user = await fixtures.createUser(t, 'offline');
    const id = await fixtures.createRepo(t, user.workspaceId, 'offline-old', 'failed');

    down();
    try {
      const [added, retried] = await Promise.all([
        post('/repositories', user.cookie, { githubUrl: 'https://github.com/test/offline' }),
        post(`/repositories/${id}/retry-embedding`, user.cookie),
      ]);
      await unavailable(added);
      await unavailable(retried);
      assert.deepEqual((await rows(user.workspaceId)).map((row) => row.status), ['failed']);
    } finally {
      await up();
    }
  });

  it('reports itself unhealthy instead of not answering', { timeout: 30_000 }, async () => {
    down();
    try {
      const res = await t.app.request('/health');
      assert.equal(res.status, 503);
      const body = await res.json() as { ok: boolean; checks: { redis: { ok: boolean } } };
      assert.deepEqual([body.ok, body.checks.redis.ok], [false, false]);
    } finally {
      await up();
    }
  });
});

// Redis can also be lost between the rate limit and the queue.
describe('when the job cannot be queued', () => {
  for (const [how, add] of [
    ['is refused', () => Promise.reject(new Error('refused'))],
    ['is never answered', () => new Promise<never>(() => {})],
  ] as const) {
    it(`a new repository is left failed, to be tried again, if the job ${how}`, { timeout: 30_000 }, async (tc) => {
      const user = await fixtures.createUser(t, 'adder');
      const mock = tc.mock.method(t.queue.ingestionQueue, 'add', add);

      await unavailable(await post('/repositories', user.cookie, { githubUrl: 'https://github.com/test/unqueued' }));
      const [repo] = await rows(user.workspaceId);
      assert.equal(repo.status, 'failed');
      assert.match(repo.statusMessage!, /try again/i);
      const [job] = await t.db.select().from(t.schema.ingestionJobs)
        .where(t.schema.eq(t.schema.ingestionJobs.repositoryId, repo.id));
      assert.equal(job.status, 'failed');

      mock.mock.restore();
      assert.equal((await post(`/repositories/${repo.id}/retry-embedding`, user.cookie)).status, 200);
    });
  }

  it('an embed retry goes back to failed', { timeout: 30_000 }, async (tc) => {
    const user = await fixtures.createUser(t, 'retrier');
    const id = await fixtures.createRepo(t, user.workspaceId, 'synced', 'failed');
    await t.db.update(t.schema.repositories).set({ lastSyncedAt: new Date() })
      .where(t.schema.eq(t.schema.repositories.id, id));
    const mock = tc.mock.method(t.queue.embedQueue, 'add', () => Promise.reject(new Error('refused')));

    await unavailable(await post(`/repositories/${id}/retry-embedding`, user.cookie));
    assert.equal((await rows(user.workspaceId))[0].status, 'failed');

    mock.mock.restore();
    assert.equal((await post(`/repositories/${id}/retry-embedding`, user.cookie)).status, 200);
  });

  it('a repository in use stays ready when it cannot be re-embedded', { timeout: 30_000 }, async (tc) => {
    const user = await fixtures.createUser(t, 'mover');
    const id = await fixtures.createRepo(t, user.workspaceId, 'in-use');
    await t.db.insert(t.schema.chunks).values({
      repositoryId: id, filePath: 'a.ts', fileType: 'code', startLine: 1, endLine: 1, content: 'a', contentHash: 'a',
    });
    tc.mock.method(t.queue.embedQueue, 'add', () => Promise.reject(new Error('refused')));

    await unavailable(await post(`/repositories/${id}/retry-embedding`, user.cookie));
    assert.equal((await rows(user.workspaceId))[0].status, 'ready');
  });
});
