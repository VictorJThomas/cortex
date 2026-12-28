import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSequence, progressOf, statusChanges, statusText } from './repo';

test("progress is read from the worker's two messages", () => {
  assert.deepEqual(progressOf('Indexed 25/185 files'), { done: 25, total: 185 });
  assert.deepEqual(progressOf('Embedding chunks: 120/480'), { done: 120, total: 480 });
});

test('other messages have no progress, even with a ratio inside them', () => {
  for (const message of [
    null, 'Cloning repository...', 'Walking file tree...', 'Retrying embedding...',
    'Retrying after an error: fetched 3/4 objects', 'Indexed 0/0 files',
  ]) {
    assert.equal(progressOf(message), null, String(message));
  }
});

test('done never passes total', () => {
  assert.deepEqual(progressOf('Indexed 9/8 files'), { done: 8, total: 8 });
});

test('a queued repository without a message says it is waiting', () => {
  assert.equal(statusText('pending', null, false), 'Waiting to start');
  assert.equal(statusText('pending', null, true), 'Waiting for a worker');
});

test("the worker's message is not added to", () => {
  const message = 'Retrying after an error: clone failed';
  assert.equal(statusText('pending', message, true), message);
});

test('only status changes are announced, each with its repository', () => {
  const before = [
    { id: 'a', name: null, githubFullName: 'o/a', status: 'embedding' },
    { id: 'b', name: 'notes', githubFullName: null, status: 'cloning' },
    { id: 'c', name: null, githubFullName: 'o/c', status: 'ready' },
  ];
  const after = [
    { ...before[0], status: 'ready' },
    { ...before[1], status: 'failed' },
    before[2],
    { id: 'd', name: null, githubFullName: 'o/d', status: 'pending' },
  ];
  assert.equal(statusChanges(before, after), 'o/a: ready. notes: failed');
  assert.equal(statusChanges(after, after), '');
});

test('a response that arrives after a newer one is dropped', () => {
  const next = createSequence();
  const first = next();
  const second = next();
  assert.equal(second(), true);
  assert.equal(first(), false);
});

test('a slow response is still applied while no newer one has arrived', () => {
  const next = createSequence();
  const first = next();
  next();
  assert.equal(first(), true);
});
