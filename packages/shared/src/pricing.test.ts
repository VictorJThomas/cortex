import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCost, voyageCost } from './pricing';

const M = 1_000_000;

test('each kind of token is priced once, cache writes at their own rate', () => {
  assert.equal(computeCost(M, 0, 0, 'claude-sonnet-4-6', 0), 3);
  assert.equal(computeCost(0, M, 0, 'claude-sonnet-4-6', 0), 0.3);
  assert.equal(computeCost(0, 0, M, 'claude-sonnet-4-6', 0), 15);
  assert.equal(computeCost(0, 0, 0, 'claude-sonnet-4-6', M), 3.75);
  assert.equal(computeCost(M, M, M, 'claude-sonnet-4-6', M), 22.05);
});

test('prices Voyage tokens per million, by model', () => {
  assert.equal(voyageCost('voyage-code-4', 1_000_000), 0.12);
  assert.equal(voyageCost('rerank-3', 500_000), 0.025);
  assert.equal(voyageCost('rerank-3', 0), 0);
});
