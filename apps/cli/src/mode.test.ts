// Both CLIs refuse a mistyped mode before they touch the database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../..');

const commands = {
  'cortex query': ['apps/cli/src/index.ts', 'query', 'a/b', 'q'],
  'eval:retrieval': ['apps/eval/src/index.ts', 'eval:retrieval', 'none'],
  'eval:run': ['apps/eval/src/index.ts', 'eval:run', 'none', 'name'],
};

for (const [name, [script, ...args]] of Object.entries(commands)) {
  test(`${name} lists the valid modes`, () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', resolve(ROOT, script), ...args, '--mode', 'hybird'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      // Nothing listens here: any work would fail with a different message.
      env: { ...process.env, DATABASE_URL: 'postgres://none:none@127.0.0.1:1/none' },
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /hybird.*Allowed choices are .*bm25, vector, hybrid, full/);
  });
}
