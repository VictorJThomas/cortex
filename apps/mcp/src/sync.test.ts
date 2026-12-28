import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncer, type Outcome } from './sync';

// Runs that the test finishes by hand, and a clock it moves. The wait is long, so that a busy
// computer cannot end it before the test has finished its run. A test about a wait that ends
// passes a short one, and finishes nothing until it has its answer.
function harness(waitMs = 60_000) {
  let time = 1_000_000;
  const started: string[] = [];
  const finish: ((outcome: Outcome | Error) => void)[] = [];
  const failures: string[] = [];
  const check = createSyncer({
    waitMs,
    now: () => time,
    onError: (name) => failures.push(name),
    run: (name) => new Promise<Outcome>((resolve, reject) => {
      started.push(name);
      finish.push((outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome)));
    }),
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return { check, started, finish, failures, tick, pass: (ms: number) => { time += ms; } };
}
const a = { name: 'a', key: '1' };
const b = { name: 'b', key: '1' };

test('syncs at first, then only when the last check is older than 60 seconds', async () => {
  const h = harness();
  const first = h.check([a], ['a']);
  await h.tick();
  h.finish[0]('done');
  assert.deepEqual(await first, { running: [], busy: [] });

  h.pass(59_000);
  await h.check([a], ['a']);
  assert.equal(h.started.length, 1);

  h.pass(2_000);
  const later = h.check([a], ['a']);
  await h.tick();
  assert.equal(h.started.length, 2);
  h.finish[1]('done');
  await later;
});

test('a project whose config changed is synced at once', async () => {
  const h = harness();
  const first = h.check([a], ['a']);
  await h.tick();
  h.finish[0]('done');
  await first;
  const changed = h.check([{ name: 'a', key: '2' }], ['a']);
  await h.tick();
  assert.equal(h.started.length, 2);
  h.finish[1]('done');
  await changed;
});

test('waits briefly, and never runs two syncs at once', async () => {
  const h = harness(20);
  assert.deepEqual(await h.check([a, b], ['a', 'b']), { running: ['a', 'b'], busy: [] });
  assert.deepEqual(await h.check([a, b], ['a']), { running: ['a'], busy: [] });
  assert.deepEqual(h.started, ['a'], 'b waits its turn, and a is not started again');
  h.finish[0]('done');
  await h.tick();
  assert.deepEqual(h.started, ['a', 'b']);
  h.finish[1]('done');
});

test('does not wait for a project that was not asked for', async () => {
  const h = harness();
  assert.deepEqual(await h.check([a], []), { running: [], busy: [] });
});

test('a sync held elsewhere is reported and tried again at the next request', async () => {
  const h = harness();
  const first = h.check([a], ['a']);
  await h.tick();
  h.finish[0]('busy');
  assert.deepEqual(await first, { running: [], busy: ['a'] });
  const second = h.check([a], ['a']);
  await h.tick();
  assert.equal(h.started.length, 2);
  h.finish[1]('done');
  assert.deepEqual(await second, { running: [], busy: [] });
});

test('a failing sync does not fail the request, and waits its turn to run again', async () => {
  const h = harness();
  const first = h.check([a], ['a']);
  await h.tick();
  h.finish[0](new Error('no folder'));
  assert.deepEqual(await first, { running: [], busy: [] });
  assert.deepEqual(h.failures, ['a']);
  await h.check([a], ['a']);
  assert.equal(h.started.length, 1);
});

test('a config that changes while its sync runs is synced again when that one ends', async () => {
  const h = harness(20);
  await h.check([a], ['a']);
  assert.deepEqual(await h.check([{ name: 'a', key: '2' }], ['a']), { running: ['a'], busy: [] });
  assert.equal(h.started.length, 1);
  h.finish[0]('done');
  await h.tick();
  await h.tick();
  assert.equal(h.started.length, 2);
  h.finish[1]('done');
  await h.tick();
  await h.check([{ name: 'a', key: '2' }], ['a']);
  assert.equal(h.started.length, 2);
});
