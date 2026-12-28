import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregateRetrievalMetrics, scoreRanking } from '@cortex/shared/eval-metrics';
import { coincidences, comparableRuns, curveOf, meansOver, missingFrom, runLabel, spreadLabels } from './eval-curve';
import type { Run, RunRow } from './evals';
import { formatDay } from './format';

const run = (summary: unknown, config: unknown = { kind: 'retrieval' }, id = 'r1'): Run =>
  ({ id, name: id, config, startedAt: '2026-01-01T00:00:00Z', summary });
const row = (r: Run): RunRow => ({ run: r, dataset: { id: 'd', name: 'd' }, repo: { id: 'p', name: null, githubFullName: 'o/n' } });

// Two anchors, found at rank 2 and rank 4, and one question whose only anchor is missed.
const summary = {
  retrieval: aggregateRetrievalMetrics([
    scoreRanking([[], [0], [], [1], [], [], [], [], [], []], 2),
    scoreRanking([[], [], [], [], [], [], [], [], [], []], 1),
  ]),
};

test('the curve holds the stored values of the metric functions, in k order', () => {
  const curve = curveOf(run(summary))!;
  assert.equal(curve.count, 2);
  assert.deepEqual(curve.ks, [1, 3, 5, 10]);
  assert.deepEqual(curve.series.map((s) => s.label), ['Hit rate', 'Recall', 'Precision', 'nDCG']);
  assert.deepEqual(curve.series[0].values, { 1: 0, 3: 0.5, 5: 0.5, 10: 0.5 });
  assert.deepEqual(curve.series[1].values, { 1: 0, 3: 0.25, 5: 0.5, 10: 0.5 });
  assert.deepEqual(curve.series[2].values, summary.retrieval.precision_at_k);
  assert.deepEqual(curve.series[3].values, summary.retrieval.ndcg_at_k);
  assert.equal(missingFrom(curve), null);
});

test('an old run shows what it has and names what is missing, without zeros', () => {
  const curve = curveOf(run({ retrieval: { count: 50, recall_at_5_mean: 0.9, recall_at_10_mean: 1, hit_at_5_mean: 0.8, hit_at_10_mean: 0.85, mrr_mean: 0.5 } }))!;
  assert.deepEqual(curve.ks, [5, 10]);
  assert.deepEqual(curve.series.map((s) => s.label), ['Hit rate', 'Recall']);
  assert.deepEqual(curve.series[0].values, { 5: 0.9, 10: 1 });
  assert.equal(missingFrom(curve), 'No values at k = 1 and 3. No precision or nDCG.');
});

test('there is no curve for agent runs, unfinished ones or runs with nothing scored', () => {
  assert.equal(curveOf(run(summary, { kind: 'agent' })), null);
  assert.equal(curveOf(run(summary, {})), null);
  assert.equal(curveOf(run(null)), null);
  assert.equal(curveOf(run({ retrieval: aggregateRetrievalMetrics([]) })), null);
});

test('only other retrieval runs that have a curve can be compared', () => {
  const rows = [run(summary), run(summary, { kind: 'retrieval' }, 'r2'), run(summary, { kind: 'agent' }, 'a'), run(null, { kind: 'retrieval' }, 'u')].map(row);
  assert.deepEqual(comparableRuns(rows, 'r1').map((r) => r.run.id), ['r2']);
});

test('the number of questions is stated once, with the coverage only when it adds something', () => {
  const full = { ...run(summary), exampleCount: 2, summary: { ...summary, completed: 2, unscored: 0 } };
  assert.equal(meansOver(curveOf(full)!, full), 'means over 2 questions');
  const partial = { ...full, exampleCount: 3, summary: { ...summary, completed: 3, unscored: 1 } };
  assert.equal(meansOver(curveOf(partial)!, partial), 'means over 2 questions (3 questions, 1 unscored)');
});

test('an unknown count of unscored questions does not repeat the number of questions', () => {
  const old = { ...run(summary), exampleCount: 2, summary: { ...summary, completed: 2 } };
  assert.equal(meansOver(curveOf(old)!, old), 'means over 2 questions, unscored unknown');
});

test('a k above the top-k of the run is not measured, and the reason is given', () => {
  const curve = curveOf(run(summary, { kind: 'retrieval', topK: 5 }))!;
  assert.deepEqual(curve.ks, [1, 3, 5]);
  assert.deepEqual(curve.unmeasured, [10]);
  assert.deepEqual(curve.series[0].values, { 1: 0, 3: 0.5, 5: 0.5 });
  assert.equal(missingFrom(curve), 'Not measured at k = 10: the run retrieved 5 results per question (top-k 5).');
  for (const config of [{ kind: 'retrieval' }, { kind: 'retrieval', topK: 10 }]) {
    assert.deepEqual(curveOf(run(summary, config))!.ks, [1, 3, 5, 10]);
    assert.deepEqual(curveOf(run(summary, config))!.unmeasured, []);
  }
});

test('lines of one run that coincide at every point are named', () => {
  assert.equal(coincidences(curveOf(run(summary))!), null);
  const same = { 1: 0.25, 3: 0.5, 5: 0.5, 10: 0.5 };
  const curve = curveOf(run({ retrieval: { ...summary.retrieval, hit_rate_at_k: same, recall_at_k: { ...same } } }))!;
  assert.equal(coincidences(curve), 'Hit rate and recall are equal at every k, so their lines lie on each other.');
});

test('runs with the same name and day are told apart by time, then by id', () => {
  const at = (id: string, startedAt: string, name = 'nightly'): Run => ({ ...run(summary, { kind: 'retrieval' }, id), name, startedAt });
  const date = (r: Run) => formatDay(r.startedAt);
  // In UTC like the day: the two must not disagree for a reader near midnight.
  const time = (r: Run) => `${r.startedAt.slice(11, 16)} UTC`;
  const a = at('aaaaaaaa-1', '2026-01-02T10:00:00Z');
  const b = at('bbbbbbbb-2', '2026-01-02T11:00:00Z');
  const c = at('cccccccc-3', '2026-01-02T11:00:30Z');
  const d = at('dddddddd-4', '2026-01-02T11:00:00Z', 'weekly');
  const all = [a, b, c, d];
  assert.deepEqual(runLabel(a, all), { option: `nightly, ${date(a)}, ${time(a)}`, legend: `nightly, ${date(a)}, ${time(a)}` });
  assert.equal(runLabel(b, all).option, `nightly, ${date(b)}, ${time(b)} (bbbbbbbb)`);
  assert.equal(runLabel(c, all).legend, `nightly, ${date(c)}, ${time(c)} (cccccccc)`);
  assert.deepEqual(runLabel(d, all), { option: `weekly, ${date(d)}`, legend: 'weekly' });
});

test('labels at the same height are spread apart and stay inside the plot', () => {
  assert.deepEqual(spreadLabels([10, 80], 14, 0, 100), [10, 80]);
  assert.deepEqual(spreadLabels([50, 50, 50], 14, 0, 100), [50, 64, 78]);
  assert.deepEqual(spreadLabels([99, 98], 14, 0, 100), [100, 86]);
});
