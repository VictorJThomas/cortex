import { it } from 'node:test';
import assert from 'node:assert/strict';
import { withReranked } from './rank';

it('fills the places of the reranked items in rerank order and moves nothing else', () => {
  const fused = ['on1', 'off1', 'on2', 'off2', 'on3'];
  const isRanked = (x: string) => x.startsWith('on');
  assert.deepEqual(withReranked(fused, isRanked, ['on3', 'on1', 'on2']), ['on3', 'off1', 'on1', 'off2', 'on2']);
  // Only as many as there are places.
  assert.deepEqual(withReranked(fused.slice(0, 2), isRanked, ['on3']), ['on3', 'off1']);
});
