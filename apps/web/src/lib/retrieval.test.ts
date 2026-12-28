import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnHeading, pickRetrieval, scoreLabel, searchAnnouncement } from './retrieval';

const body = { results: [], latencyMs: 12 };
const sentence = 'semantic search unavailable: keyword results only';

test('degraded messages are kept', () => {
  assert.deepEqual(pickRetrieval({ ...body, degraded: [sentence] })?.degraded, [sentence]);
});

test('an empty or absent degraded field means nothing to report', () => {
  assert.deepEqual(pickRetrieval({ ...body, degraded: [] })?.degraded, []);
  assert.deepEqual(pickRetrieval(body)?.degraded, []);
});

test('only text can be shown as a message', () => {
  assert.deepEqual(pickRetrieval({ ...body, degraded: [sentence, '', null, { a: 1 }] })?.degraded, [sentence]);
  assert.deepEqual(pickRetrieval({ ...body, degraded: 'down' })?.degraded, []);
});

test('a body without a result list is rejected, not read as no results', () => {
  assert.equal(pickRetrieval({ degraded: [sentence] }), undefined);
  assert.equal(pickRetrieval(null), undefined);
});

test('a degraded column is headed by what was asked for, not by what it holds', () => {
  assert.equal(columnHeading('Vector', []), 'Vector');
  assert.equal(columnHeading('Vector', [sentence]), 'Vector requested');
});

test('a score is called a rerank score only when the result was reranked', () => {
  assert.equal(scoreLabel({ provenance: { rrf: 0.02, rerank: { rank: 1, score: 0.9 } } }), 'rerank score');
  assert.equal(scoreLabel({ provenance: { rrf: 0.02 } }), 'score');
  assert.equal(scoreLabel({}), 'score');
});

test('the announcement names what is searching, then what was degraded', () => {
  assert.equal(searchAnnouncement(['BM25'], null), 'Searching BM25');
  assert.equal(searchAnnouncement([], null), '');
  assert.equal(searchAnnouncement([], [{ label: 'BM25', degraded: [] }]), 'Search finished');
  assert.equal(
    searchAnnouncement([], [{ label: 'Vector', degraded: [sentence] }, { label: 'BM25', degraded: [] }]),
    `Search finished. Vector: ${sentence}`,
  );
});
