import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitBlocks } from './fit';

test('blocks and the pointers to the rest stay inside the budget together', () => {
  const hits = Array.from({ length: 20 }, (_, i) => ({ block: `${i} ${'é'.repeat(300)}`, pointer: `- ${i} ${'p'.repeat(100)}` }));
  for (const budget of [0, 500, 1500, 5000, 100_000]) {
    const { blocks, pointers, unlisted } = fitBlocks(hits, budget);
    const bytes = [...blocks, ...pointers].reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    assert.ok(bytes <= budget, `${bytes} of ${budget}`);
    assert.equal(blocks.length + pointers.length + unlisted, hits.length);
  }
  assert.equal(fitBlocks(hits, 100_000).blocks.length, 20);
});
