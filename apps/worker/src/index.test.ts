import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/** Starts the worker against a port where no Redis listens, so it takes no job. */
function start(script: string, env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: join(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: 'postgres://cortex:cortex_test@127.0.0.1:1/none',
      REDIS_URL: 'redis://127.0.0.1:1',
      VOYAGE_API_KEY: 'test',
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      ...env,
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { status: run.status, output: run.stdout + run.stderr };
}

test('the worker does not start with an invalid REDIS_URL', () => {
  const { status, output } = start("import('./src/index.ts').then(() => process.exit(0))", {
    REDIS_URL: 'http://someone:s3cretvalue@nowhere',
  });
  assert.equal(status, 1, output);
  assert.match(output, /REDIS_URL is not a valid/);
  assert.doesNotMatch(output, /s3cretvalue|worker ready/);
});

// ioredis attaches the failed command, arguments included, to the errors it emits.
test('a worker connection error is logged by its message only', () => {
  const { status, output } = start(`import('./src/index.ts').then((m) => {
    const workers = m.default ?? m;
    for (const name of ['worker', 'embedWorker']) {
      const err = Object.assign(new Error('failure of ' + name), { command: { name: 'auth', args: ['s3cretvalue'] } });
      workers[name].emit('error', err);
    }
    setTimeout(() => process.exit(0), 200);
  })`);
  assert.equal(status, 0, output);
  assert.match(output, /failure of worker/);
  assert.match(output, /failure of embedWorker/);
  assert.doesNotMatch(output, /s3cretvalue/);
});
