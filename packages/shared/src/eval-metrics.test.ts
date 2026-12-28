import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateRetrievalMetrics, hitRateAtK, mrr, ndcgAtK, precisionAtK, readRetrievalMetrics,
  recallAtK, runKind, scoreRanking,
} from './eval-metrics';

const near = (actual: number | null | undefined, expected: number) =>
  assert.ok(actual != null && Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

// Each entry lists the anchors that the result at that rank covers.
// Anchor 0 at ranks 2 and 3, anchor 1 at rank 5, anchor 2 never.
const ranking = [[], [0], [0], [], [1]];

test('hit rate, recall and precision count anchors, not chunks', () => {
  assert.deepEqual([1, 3, 5, 10].map((k) => hitRateAtK(ranking, 3, k)), [0, 1, 1, 1]);
  assert.deepEqual([1, 3, 5, 10].map((k) => recallAtK(ranking, 3, k)), [0, 1 / 3, 2 / 3, 2 / 3]);
  assert.deepEqual([1, 3, 5, 10].map((k) => precisionAtK(ranking, k)), [0, 2 / 3, 3 / 5, 3 / 10]);
  assert.equal(mrr(ranking), 0.5);
});

test('a second chunk of a found anchor earns no nDCG gain', () => {
  const ideal = 1 + 1 / Math.log2(3) + 1 / Math.log2(4);
  near(ndcgAtK(ranking, 3, 10), (1 / Math.log2(3) + 1 / Math.log2(6)) / ideal);
  assert.equal(ndcgAtK(ranking, 3, 1), 0);
  assert.equal(ndcgAtK([[0], [1]], 2, 10), 1);
  assert.equal(ndcgAtK([[0], [0]], 1, 10), 1);
});

test('scoreRanking reports every metric at k = 1, 3, 5 and 10', () => {
  const scores = scoreRanking(ranking, 3);
  assert.deepEqual(scores.recall_at_k, { 1: 0, 3: 1 / 3, 5: 2 / 3, 10: 2 / 3 });
  assert.deepEqual(scores.hit_rate_at_k, { 1: 0, 3: 1, 5: 1, 10: 1 });
  assert.deepEqual(Object.keys(scores.precision_at_k), ['1', '3', '5', '10']);
  assert.deepEqual(Object.keys(scores.ndcg_at_k), ['1', '3', '5', '10']);
});

test('old stored metrics are read under their real names, without rewriting them', () => {
  // Old names: recall_at_5 meant "any found", hit_at_5 meant "share found".
  const perQuestion = { recall_at_5: 1, recall_at_10: 1, hit_at_5: 0.5, hit_at_10: 0.75, mrr: 0.25, file_recall_at_5: 1 };
  const copy = structuredClone(perQuestion);
  const expected = {
    hit_rate_at_k: { 5: 1, 10: 1 }, recall_at_k: { 5: 0.5, 10: 0.75 },
    precision_at_k: {}, ndcg_at_k: {}, mrr: 0.25, file_recall_at_5: 1,
  };
  assert.deepEqual(readRetrievalMetrics(perQuestion), expected);
  assert.deepEqual(perQuestion, copy);
  const summary = { count: 50, recall_at_5_mean: 1, recall_at_10_mean: 1, hit_at_5_mean: 0.5, hit_at_10_mean: 0.75, mrr_mean: 0.25, file_recall_at_5_mean: 1 };
  assert.deepEqual(readRetrievalMetrics(summary), expected);
});

test('new metrics pass through, unscored and missing ones read as null', () => {
  const scores = { ...scoreRanking([[0]], 1), file_recall_at_5: 1 };
  assert.deepEqual(readRetrievalMetrics({ ...scores, anchor_count: 1, unresolved_anchors: [] }), scores);
  assert.equal(readRetrievalMetrics({ anchor_count: 0, unresolved_anchors: [] }), null);
  assert.equal(readRetrievalMetrics(null), null);
  assert.equal(readRetrievalMetrics(undefined), null);
});

test('aggregation leaves unscored questions out instead of counting them as misses', () => {
  const found = { ...scoreRanking([[0]], 1), file_recall_at_5: 1 };
  const unscored = { anchor_count: 0, unresolved_anchors: [{ path: 'a.ts', quote: 'gone' }] };
  const summary = aggregateRetrievalMetrics([found, unscored]);
  assert.equal(summary.count, 1);
  assert.equal(summary.recall_at_k[5], 1);

  const empty = aggregateRetrievalMetrics([unscored]);
  assert.equal(empty.count, 0);
  assert.equal(empty.mrr, null);
  assert.deepEqual(empty.recall_at_k, {});
});

test('a k that not every question has is not averaged', () => {
  const summary = aggregateRetrievalMetrics([
    { ...scoreRanking([[0]], 1), file_recall_at_5: 1 },
    { recall_at_5: 0, recall_at_10: 0, hit_at_5: 0, hit_at_10: 0, mrr: 0, file_recall_at_5: 0 },
  ]);
  assert.deepEqual(summary.hit_rate_at_k, { 5: 0.5, 10: 0.5 });
  assert.deepEqual(summary.ndcg_at_k, {});
});

test('runs without a kind are agent runs', () => {
  assert.equal(runKind({ kind: 'retrieval' }), 'retrieval');
  assert.equal(runKind({ agentModel: 'x' }), 'agent');
  assert.equal(runKind(null), 'agent');
});
