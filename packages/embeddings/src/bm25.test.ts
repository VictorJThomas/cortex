import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, createIndexCache, search, tokenize, type Bm25Doc } from './bm25';

const includes = (text: string, ...terms: string[]) => {
  const tokens = tokenize(text);
  for (const term of terms) assert.ok(tokens.includes(term), `${text}: no "${term}" in ${tokens}`);
};

test('tokenizer splits identifiers and keeps the whole one', () => {
  includes('createMiddleware', 'createmiddlewar', 'creat', 'middlewar');
  includes('HTTPServer', 'httpserver', 'http', 'server');
  includes('max_retry_count', 'max_retry_count', 'max', 'retry', 'count');
  includes('loop-openai.ts', 'loop-openai.ts', 'loop', 'openai', 'ts');
  includes('sha256Hash', 'sha256hash', 'sha', '256', 'hash');
});

test('tokenizer keeps Unicode letters, drops stop words and stems lightly', () => {
  assert.deepEqual(tokenize('the Año of it'), ['año']);
  for (const [a, b] of [
    ['queries', 'query'],
    ['classes', 'class'],
    ['branches', 'branch'],
    ['stored', 'store'],
    ['storing', 'stores'],
    ['running', 'runs'],
  ]) {
    assert.deepEqual(tokenize(a), tokenize(b), `${a} / ${b}`);
  }
});

test('matches a hand-computed score, with word statistics over all sources', () => {
  // d1 "cat dog" (len 2), d2 "fox" (len 1) in source A; d3 "cat cat owl" (len 3) in source B.
  // N = 3, avgdl = (2 + 1 + 3) / 3 = 2, df(cat) = 2 (one in each source).
  // idf = ln(1 + (N - df + 0.5) / (df + 0.5)) = ln(1 + 1.5 / 2.5) = ln 1.6 = 0.470004
  // score = idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * len / avgdl)), k1 = 1.2, b = 0.75
  // d1: tf 1, len 2: idf * 2.2 / (1 + 1.2 * (0.25 + 0.75 * 1.0)) = idf * 2.2 / 2.2  = 0.470004
  // d3: tf 2, len 3: idf * 4.4 / (2 + 1.2 * (0.25 + 0.75 * 1.5)) = idf * 4.4 / 3.65 = 0.566580
  const a = buildIndex([
    { id: 'd1', content: 'cat dog' },
    { id: 'd2', content: 'fox' },
  ]);
  const b = buildIndex([{ id: 'd3', content: 'cat cat owl' }]);

  const hits = search([a, b], 'cat cat emu');
  assert.deepEqual(
    hits.map((h) => [h.id, h.score.toFixed(6), h.terms]),
    [
      ['d3', '0.566580', ['cat']],
      ['d1', '0.470004', ['cat']],
    ],
  );
});

test('a symbol name counts three times and a path once', () => {
  const docs: Bm25Doc[] = [
    { id: 'symbol', content: 'fox owl', symbol: 'cat' },
    { id: 'path', content: 'fox owl', path: 'cat' },
    { id: 'thrice', content: 'fox owl cat cat cat' },
  ];
  const [first, second, third] = search([buildIndex(docs)], 'cat');
  // Weighted tf and length: symbol and thrice are both tf 3, len 5, so they score the same.
  assert.deepEqual([first.id, second.id, third.id], ['symbol', 'thrice', 'path']);
  assert.equal(first.score, second.score);
});

test('ties break by id, whatever the input order, and limit applies', () => {
  const index = buildIndex(['c', 'a', 'b'].map((id) => ({ id, content: 'cat' })));
  assert.deepEqual(search([index], 'cat', 2).map((h) => h.id), ['a', 'b']);
});

test('empty sources and empty queries return nothing', () => {
  assert.deepEqual(search([], 'cat'), []);
  assert.deepEqual(search([buildIndex([])], 'cat'), []);
  assert.deepEqual(search([buildIndex([{ id: 'a', content: 'cat' }])], 'the'), []);
});

function loaderFor(calls: string[], name: string) {
  return async () => {
    calls.push(name);
    return [{ id: name, content: 'cat dog owl' }];
  };
}

test('cache loads once per version, including concurrent calls', async () => {
  const cache = createIndexCache(1_000_000);
  const calls: string[] = [];
  const [x, y] = await Promise.all([
    cache.get('s', 'v1', loaderFor(calls, 'first')),
    cache.get('s', 'v1', loaderFor(calls, 'second')),
  ]);
  assert.equal(x, y);
  assert.equal(await cache.get('s', 'v1', loaderFor(calls, 'third')), x);
  assert.deepEqual(calls, ['first']);

  await cache.get('s', 'v2', loaderFor(calls, 'v2'));
  assert.deepEqual(calls, ['first', 'v2']);
});

test('cache does not keep a failed load', async () => {
  const cache = createIndexCache(1_000_000);
  await assert.rejects(cache.get('s', 'v1', async () => Promise.reject(new Error('down'))), /down/);
  const calls: string[] = [];
  await cache.get('s', 'v1', loaderFor(calls, 'retry'));
  assert.deepEqual(calls, ['retry']);
});

test('cache evicts the least recently used source over the byte limit', async () => {
  const size = buildIndex([{ id: 'a', content: 'cat dog owl' }]).bytes;
  const cache = createIndexCache(size * 2 + 10);
  const calls: string[] = [];
  const get = (s: string) => cache.get(s, 'v1', loaderFor(calls, s));

  await get('a');
  await get('b');
  await get('a'); // b is now the oldest
  await get('c'); // evicts b
  await get('a');
  await get('b');
  assert.deepEqual(calls, ['a', 'b', 'c', 'b']);
});

test('building a large index leaves the event loop free', async () => {
  const content = 'export function loadUserSession(requestContext) { return requestContext.session; }\n'.repeat(20);
  const docs = Array.from({ length: 2000 }, (_, i) => ({ id: `${i}`, content }));
  let turns = 0;
  let building = true;
  const tick = () => { turns++; if (building) setImmediate(tick); };
  setImmediate(tick);
  await createIndexCache(100_000_000).get('s', 'v1', async () => docs);
  building = false;
  assert.ok(turns > 2, `the event loop ran ${turns} times`);
});

test('reports an index over the cache limit once', async () => {
  const oversize: [string, number][] = [];
  const cache = createIndexCache(10, (sourceId, bytes) => oversize.push([sourceId, bytes]));
  const load = async () => [{ id: 'a', content: 'cat dog owl' }];
  await cache.get('s', 'v1', load);
  await cache.get('s', 'v2', load);
  assert.equal(oversize.length, 1);
  assert.equal(oversize[0][0], 's');
  assert.ok(oversize[0][1] > 10);
});

test('matched terms are the words of the query', () => {
  const [hit] = search([buildIndex([{ id: 'a', content: 'session guard' }])], 'Guarding sessions and guards');
  assert.deepEqual(hit.terms, ['Guarding', 'sessions']);
});
