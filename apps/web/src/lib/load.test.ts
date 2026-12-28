import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorMessage, listOf, load, OFFLINE_MESSAGE } from './load';

const respond = (status: number, body: unknown) => async () =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const pick = listOf<{ id: string }>('repositories');

test('an empty list is data, not a failure', async () => {
  assert.deepEqual(await load(respond(200, { repositories: [] }), pick), { ok: true, data: [] });
});

test('a failed status is an error, never an empty list', async () => {
  assert.deepEqual(await load(respond(500, 'boom'), pick), { ok: false, status: 500, message: 'The server answered with status 500.' });
});

test('the reason the API gives is kept', async () => {
  assert.deepEqual(await load(respond(429, { error: 'Rate limit exceeded.' }), pick), { ok: false, status: 429, message: 'Rate limit exceeded.' });
});

test('a network failure is an error without a status', async () => {
  const result = await load(async () => { throw new TypeError('fetch failed'); }, pick);
  assert.deepEqual(result, { ok: false, status: null, message: OFFLINE_MESSAGE });
});

test('a success with an unexpected body is an error', async () => {
  for (const body of ['<html>', {}, { repositories: null }, null]) {
    const result = await load(respond(200, body), pick);
    assert.equal(result.ok, false, JSON.stringify(body));
  }
});

test('only a text error is shown: validation errors are objects', () => {
  assert.equal(errorMessage({ success: false, error: { name: 'ZodError' } }, 'fallback'), 'fallback');
  assert.equal(errorMessage({ error: '' }, 'fallback'), 'fallback');
  assert.equal(errorMessage(null, 'fallback'), 'fallback');
});
