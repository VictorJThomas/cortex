// What the API's own Redis client and the database client print for a value they cannot read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const SECRET = 's3cretvalue';
const root = resolve(__dirname, '../../..');

function load(file: string, env: Record<string, string>) {
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', '-e', `import(${JSON.stringify(`./${file}`)}).then(() => setTimeout(() => process.exit(0), 200))`],
    { cwd: join(root, 'apps/api'), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(typeof run.status, 'number', 'the process did not finish');
  return { status: run.status, output: run.stdout + run.stderr };
}

test('connection settings are not logged by the API Redis client', () => {
  const { status, output } = load('src/lib/redis.ts', { REDIS_URL: `redis://someone:${SECRET}@[nowhere` });
  assert.notEqual(status, 0);
  assert.match(output, /REDIS_URL is not a valid/);
  assert.ok(!output.includes(SECRET), output);
});

test('connection settings are not logged by the database client', () => {
  const { status, output } = load('../../packages/db/src/client.ts', {
    DATABASE_URL: `postgres://someone:${SECRET}@[nowhere/x`,
  });
  assert.notEqual(status, 0);
  assert.match(output, /DATABASE_URL is not a valid/);
  assert.ok(!output.includes(SECRET), output);
});

test('connection settings are not logged by the migration script', () => {
  for (const DATABASE_URL of [
    `postgres://someone:${SECRET}@[nowhere/x`,
    // A password may contain reserved characters.
    `postgres://someone:first@${SECRET}@127.0.0.1:1/x`,
  ]) {
    const { status, output } = load('../../packages/db/src/migrate.ts', { DATABASE_URL });
    assert.notEqual(status, 0);
    assert.ok(!output.includes(SECRET), output);
  }
});

// ioredis attaches the failed command, arguments included, to the errors it emits.
test('an error of any API Redis client is logged by its message only', () => {
  const script = `Promise.all([import('./src/lib/redis.ts'), import('./src/lib/turn-stream.ts')]).then(([a, b]) => {
    const { redis } = a.default ?? a;
    const turns = b.default ?? b;
    const clients = [redis];
    const duplicate = redis.duplicate.bind(redis);
    redis.duplicate = () => clients[clients.push(duplicate()) - 1];
    turns.subscribeCancel('turn', () => {});
    turns.readTurn({ turnId: 'turn', signal: AbortSignal.abort(), onEvent: () => {} });
    clients.forEach((client, i) => client.emit('error',
      Object.assign(new Error('failure of client ' + i), { command: { name: 'auth', args: ['${SECRET}'] } })));
    setTimeout(() => process.exit(0), 200);
  })`;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: join(root, 'apps/api'),
    env: { ...process.env, REDIS_URL: 'redis://127.0.0.1:1', NODE_ENV: 'production', LOG_LEVEL: 'info' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  const output = run.stdout + run.stderr;
  assert.equal(run.status, 0, output);
  for (const i of [0, 1, 2]) assert.match(output, new RegExp(`failure of client ${i}`));
  assert.ok(!output.includes(SECRET), output);
});
