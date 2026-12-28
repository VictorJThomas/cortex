import { test } from 'node:test';
import assert from 'node:assert/strict';
import { count, formatDay } from './format';

test('one of a thing is singular, anything else is plural', () => {
  assert.equal(count(1, 'file'), '1 file');
  assert.equal(count(0, 'chunk'), '0 chunks');
  assert.equal(count(13054, 'chunk'), '13,054 chunks');
});

test('a date reads the same on every computer', () => {
  assert.equal(formatDay('2026-12-23T23:30:00.000Z'), '23 Dec 2026');
});
