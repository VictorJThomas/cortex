import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Redis from 'ioredis';

const url = new URL(process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6381');
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'tests only use a local Redis');
if (url.pathname.length <= 1) url.pathname = '/14';

test('jobs go to the database number of REDIS_URL', { timeout: 20_000 }, async (t) => {
  process.env.REDIS_URL = url.href;
  const queue = await import('./index');
  const numbered = new Redis(url.href);
  t.after(async () => {
    await numbered.quit();
    await queue.ingestionQueue.close();
    await queue.embedQueue.close();
    await queue.ingestionQueueEvents.close();
  });

  const jobId = randomUUID();
  const job = await queue.ingestionQueue.add('ingest', { repositoryId: jobId }, { jobId });
  const found = await numbered.exists(`bull:${queue.INGESTION_QUEUE}:${jobId}`);
  await job.remove();

  assert.equal(found, 1);
});

// Each of these would otherwise reach a Redis that nobody named, or end up in a connection error.
for (const value of ['redis://someone:s3cretvalue@[nowhere', 'http://someone:s3cretvalue@nowhere']) {
  test(`an invalid REDIS_URL stops the process and is not logged (${value.split(':')[0]})`, () => {
    const run = spawnSync(
      process.execPath,
      ['--import', 'tsx', '-e', "import('./src/index.ts').then(() => process.exit(0))"],
      { cwd: join(__dirname, '..'), env: { ...process.env, REDIS_URL: value }, encoding: 'utf8', timeout: 20_000 },
    );
    const output = run.stdout + run.stderr;
    assert.equal(run.status, 1, output);
    assert.match(output, /REDIS_URL is not a valid/);
    assert.doesNotMatch(output, /s3cretvalue|someone|nowhere/);
  });
}

// ioredis attaches the failed command, arguments included, to the errors it emits.
test('a connection error is logged by its message only', () => {
  const script = `import('./src/index.ts').then((m) => {
    const queue = m.default ?? m;
    for (const name of ['ingestionQueue', 'embedQueue', 'ingestionQueueEvents']) {
      const err = Object.assign(new Error('failure of ' + name), { command: { name: 'auth', args: ['s3cretvalue'] } });
      queue[name].emit('error', err);
    }
    setTimeout(() => process.exit(0), 200);
  })`;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: join(__dirname, '..'),
    env: { ...process.env, REDIS_URL: 'redis://127.0.0.1:1', NODE_ENV: 'production', LOG_LEVEL: 'info' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  const output = run.stdout + run.stderr;
  assert.equal(run.status, 0, output);
  for (const name of ['ingestionQueue', 'embedQueue', 'ingestionQueueEvents']) {
    assert.match(output, new RegExp(`failure of ${name}`));
  }
  assert.doesNotMatch(output, /s3cretvalue/);
});
