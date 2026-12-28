import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capState, chartScale, dailySeries, formatDollars, pickUsage } from './usage';

const row = (day: string, costUsd: number, requestCount = 1) => ({ day, costUsd, requestCount });

test('days without usage are zero, across a month boundary', () => {
  assert.deepEqual(dailySeries([row('2026-02-28', 2, 3)], '2026-03-02', 4), [
    row('2026-02-27', 0, 0), row('2026-02-28', 2, 3), row('2026-03-01', 0, 0), row('2026-03-02', 0, 0),
  ]);
});

test('the window ends at the last recorded day when the browser clock is behind', () => {
  assert.deepEqual(dailySeries([row('2026-03-03', 1)], '2026-03-02', 2).map((d) => d.day), ['2026-03-02', '2026-03-03']);
});

test('the cap sets the scale while spend stays under it', () => {
  const scale = chartScale([1, 2.5], 5);
  assert.equal(scale.ratio(5), 1);
  assert.equal(scale.ratio(2.5), 0.5);
  assert.equal(scale.capRatio, 1);
});

test('spend over the cap sets the scale, and the cap line drops below the top', () => {
  const scale = chartScale([10, 1], 5);
  assert.equal(scale.ratio(10), 1);
  assert.equal(scale.capRatio, 0.5);
});

test('no cap and no spend do not divide by zero', () => {
  const scale = chartScale([0, 0], 0);
  assert.equal(scale.ratio(0), 0);
  assert.equal(scale.capRatio, null);
});

test('the cap is reached only when spend gets to it, as the API decides', () => {
  assert.equal(capState(4.999, 5), 'near');
  assert.equal(capState(5, 5), 'reached');
  assert.equal(capState(3.75, 5), 'near');
  assert.equal(capState(3.7, 5), 'under');
  assert.equal(capState(1, 0), 'under');
});

test('a malformed usage body is rejected, not read as no usage', () => {
  assert.deepEqual(pickUsage({ days: [], dailyCapUsd: 5 }), { days: [], dailyCapUsd: 5 });
  assert.equal(pickUsage({ dailyCapUsd: 5 }), undefined);
  assert.equal(pickUsage({ days: [], dailyCapUsd: null }), undefined);
  assert.equal(pickUsage({ days: [{ day: '2026-01-01' }], dailyCapUsd: 5 }), undefined);
  assert.equal(pickUsage(null), undefined);
});

test('money in the usage view has one precision', () => {
  assert.deepEqual([0, 0.004, 0.42, 0.8, 5.355, 15].map(formatDollars), ['$0.00', '<$0.01', '$0.42', '$0.80', '$5.36', '$15.00']);
});
