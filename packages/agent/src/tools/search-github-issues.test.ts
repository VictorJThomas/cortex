import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ToolContext } from './types';

test('a source without a GitHub repository is not searched on GitHub', async (t) => {
  // The client needs a URL at import; the query is stubbed, so nothing connects.
  process.env.DATABASE_URL ??= 'postgres://cortex:cortex_test@127.0.0.1:5434/cortex_test';
  const { db } = await import('@cortex/db');
  const { searchGithubIssues } = await import('./search-github-issues');
  const rows = [{ githubFullName: null }];
  t.mock.method(db, 'select', () => ({ from: () => ({ where: () => ({ limit: async () => rows }) }) }));
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{"items":[]}'));

  const result = await searchGithubIssues.handler({ query: 'x' }, { repositoryId: 'r', userId: 'u' } as ToolContext);

  assert.deepEqual(result, { error: 'This source is not a GitHub repository' });
  assert.equal(fetchMock.mock.callCount(), 0);
});
