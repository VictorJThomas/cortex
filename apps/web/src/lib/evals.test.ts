import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  coverageOf, coverageText, differences, fieldToThreshold, filterQuestions, formatMetric, matchCount, metricsPresent, pickRun, pickRuns,
  metricHint, metricLabel, questionValues, rankingEvidence, readView, runValues, scoringOf, sortBy, storedName, tally, thresholdOf,
  thresholdToField, topKOf, unresolvedOf,
  viewQuery, type Question, type RunRow,
} from './evals';

const current = (hit: number, mrr: number) => ({
  hit_rate_at_k: { 5: hit }, recall_at_k: { 5: hit / 2 }, precision_at_k: {}, ndcg_at_k: {}, mrr, file_recall_at_5: null,
});

const run = (over: Partial<RunRow['run']> = {}, repo = 'acme/widgets'): RunRow => ({
  run: { id: 'r', name: 'run', config: { kind: 'agent', agentModel: 'm1' }, startedAt: '2025-01-01T00:00:00Z', ...over },
  dataset: { id: `set of ${repo}`, name: 'set' },
  repo: { id: 'p', name: null, githubFullName: repo },
});

const question = (id: string, text: string, retrieval: unknown, judge: unknown = null): Question => ({
  result: { id, retrievalMetrics: retrieval, judgeScores: judge as Question['result']['judgeScores'], latencyMs: 900, costUsd: null },
  example: { id: `e${id}`, question: text, difficulty: null },
});

test('old stored names are read by their real meaning', () => {
  const values = runValues({ retrieval: { recall_at_5_mean: 0.8, hit_at_5_mean: 0.4, mrr_mean: 0.5 } });
  assert.equal(values.hit5, 0.8);
  assert.equal(values.recall5, 0.4);
  assert.equal(values.mrr, 0.5);
  assert.equal(scoringOf({ config: {}, summary: { retrieval: { recall_at_5_mean: 0.8 } } }), 'old');
  assert.equal(scoringOf({ config: { kind: 'agent' }, summary: { retrieval: current(1, 1) } }), 'current');
  // Every run stored since the current scoring names its kind.
  assert.equal(scoringOf({ config: {}, summary: null }), 'old');
  assert.equal(scoringOf({ config: {}, summary: { latency_p50_ms: 1 } }), 'old');
  assert.equal(scoringOf({ config: { kind: 'retrieval' }, summary: null }), 'current');
  assert.match(storedName('hit5', new Set(['old'])), /recall_at_5/);
  assert.doesNotMatch(storedName('hit5', new Set(['current'])), /recall_at_5/);
  assert.match(storedName('recall5', new Set(['old', 'current'])), /hit_at_5.*recall_at_k|recall_at_k.*hit_at_5/);
});

test('a missing value is absent, never zero', () => {
  assert.deepEqual(runValues(null), {});
  // No question was judged: the stored means are zeros that mean nothing.
  const unjudged = runValues({
    judge: { count: 0, faithfulness_mean: 0, relevance_mean: 0, citation_accuracy_mean: 0 },
    retrieval: { count: 0, hit_rate_at_k: {}, recall_at_k: {}, precision_at_k: {}, ndcg_at_k: {}, mrr: null, file_recall_at_5: null },
  });
  assert.deepEqual(unjudged, {});
  assert.deepEqual(runValues({ retrieval: { count: 0, recall_at_5_mean: 0, mrr_mean: 0 } }), {});
  assert.equal(runValues({ judge: { faithfulness_mean: 0 } }).faithfulness, 0, 'a real zero stays');
  const values = questionValues(question('1', 'q', { anchor_count: 0, unresolved_anchors: [] }).result);
  assert.equal(values.hit5, undefined);
  assert.equal(values.faithfulness, undefined);
  assert.equal(values.cost, undefined);
  assert.equal(formatMetric('hit5', undefined), null);
  assert.equal(formatMetric('cost', 0), '$0.0000');
});

test('figures are formatted by what they measure', () => {
  assert.equal(formatMetric('hit5', 0.724), '72.4%');
  assert.equal(formatMetric('mrr', 0.5), '0.500');
  assert.equal(formatMetric('faithfulness', 0.9), '0.90');
  assert.equal(formatMetric('p50', 640), '640 ms');
  assert.equal(formatMetric('latency', 6340), '6.3 s');
  assert.equal(formatMetric('cost', 0.0753), '$0.0753');
});

test('sorting keeps missing values last in both directions and keeps ties in order', () => {
  const rows = [{ n: 'b', v: 0.5 }, { n: 'none' }, { n: 'a', v: 0.9 }, { n: 'c', v: 0.5 }] as { n: string; v?: number }[];
  assert.deepEqual(sortBy(rows, (r) => r.v, 'asc').map((r) => r.n), ['b', 'c', 'a', 'none']);
  assert.deepEqual(sortBy(rows, (r) => r.v, 'desc').map((r) => r.n), ['a', 'b', 'c', 'none']);
  assert.deepEqual(sortBy(rows, (r) => r.n, 'asc').map((r) => r.n), ['a', 'b', 'c', 'none']);
});

const questions = [
  question('1', 'Where is routing?', current(1, 1), { faithfulness: 0.4, relevance: 1, citation_accuracy: 1 }),
  question('2', 'How are errors handled?', current(0, 0), { faithfulness: 0.9, relevance: 1, citation_accuracy: 1 }),
  question('3', 'Where is auth?', { anchor_count: 0, unresolved_anchors: [] }),
];

test('hits, misses and unscored questions are counted apart', () => {
  assert.deepEqual(tally(questions), { total: 3, hits: 1, misses: 1, unscored: 1 });
});

test('filtering by text, metric and threshold', () => {
  const ids = (f: Parameters<typeof filterQuestions>[1]) => filterQuestions(questions, f).map((q) => q.result.id);
  assert.deepEqual(ids({ q: '', metric: null, below: null }), ['1', '2', '3']);
  assert.deepEqual(ids({ q: 'WHERE', metric: null, below: null }), ['1', '3']);
  // The misses: an unscored question is not one.
  assert.deepEqual(ids({ q: '', metric: 'hit5', below: 1 }), ['2']);
  assert.deepEqual(ids({ q: '', metric: 'faithfulness', below: 0.5 }), ['1']);
  assert.deepEqual(ids({ q: 'errors', metric: 'faithfulness', below: 0.5 }), []);
  assert.deepEqual(ids({ q: '', metric: 'hit5', below: null }), ['1', '2', '3'], 'no threshold yet');
  assert.deepEqual(metricsPresent(questions.map((q) => questionValues(q.result))), ['hit5', 'recall5', 'mrr', 'faithfulness', 'relevance', 'citation', 'latency']);
  assert.equal(matchCount(12, 50), '12 of 50 questions');
  assert.equal(matchCount(1, 1), '1 of 1 question');
});

test('the view lives in the query string and ignores nonsense', () => {
  const view = readView(new URLSearchParams('q=auth&metric=hit5&below=1&sort=mrr&dir=asc&repo=p1'));
  assert.deepEqual(view, { q: 'auth', metric: 'hit5', below: '1', sort: 'mrr', dir: 'asc', repo: 'p1', k: null, vs: null });
  assert.equal(viewQuery(view), '?q=auth&metric=hit5&below=1&sort=mrr&dir=asc&repo=p1');
  const bad = readView(new URLSearchParams('metric=nope&below=&sort=__proto__&dir=sideways'));
  assert.deepEqual(bad, { q: '', metric: null, below: null, sort: null, dir: 'desc', repo: null, k: null, vs: null });
  assert.equal(viewQuery(bad), '');
});

test('a table that mixes runs says what differs', () => {
  assert.deepEqual(differences([run(), run()]), []);
  const notes = differences([
    run({ summary: { retrieval: current(1, 1) } }),
    run({ config: { kind: 'retrieval', mode: 'hybrid', topK: 10 }, summary: { retrieval: current(1, 1) } }),
    run({ config: { retrievalMode: 'hybrid' }, summary: { retrieval: { recall_at_5_mean: 1 } } }, 'acme/other'),
  ]).join(' ');
  assert.match(notes, /agent and retrieval/i);
  assert.match(notes, /older scoring/i);
  assert.match(notes, /question sets/i);
  assert.match(differences([run(), run({ config: { kind: 'agent', agentModel: 'm2' } })]).join(' '), /models/i);
  // The word changed meaning with the search engine, so it is flagged even on its own.
  assert.match(differences([run({ config: { retrievalMode: 'hybrid' }, summary: { retrieval: { recall_at_5_mean: 1 } } })]).join(' '), /full-text/i);
});

test('unresolved anchors are shown only when the run stored them', () => {
  assert.equal(unresolvedOf({ recall_at_5: 1 }), null);
  assert.equal(unresolvedOf(null), null);
  assert.deepEqual(
    unresolvedOf({ unresolved_anchors: [{ path: 'a.ts', quote: 'x', reason: 'ambiguous' }], missing_chunk_ids: ['c'] }),
    { anchors: [{ path: 'a.ts', quote: 'x', reason: 'ambiguous' }], missingChunks: 1 },
  );
});

test('a retrieval ranking becomes selectable source ranges without invented scores', () => {
  const ranked = rankingEvidence([{ path: 'a.ts', startLine: 1, endLine: 5, relevant: true }, { nonsense: true }]);
  assert.equal(ranked.length, 1);
  assert.deepEqual(ranked[0].evidence.hits, []);
  assert.equal(ranked[0].rank, 1);
  assert.equal(ranked[0].relevant, true);
  assert.deepEqual(rankingEvidence([{ type: 'turn_start' }]), []);
  assert.deepEqual(rankingEvidence(null), []);
});

test('malformed responses are rejected', () => {
  assert.equal(pickRuns({}), undefined);
  assert.equal(pickRuns({ runs: [{}] }), undefined);
  assert.deepEqual(pickRuns({ runs: [] }), []);
  assert.equal(pickRun({ run: {} }), undefined);
  assert.equal(pickRun({ run: run().run, repository: {}, results: [null] }), undefined);
  assert.equal(pickRun({ run: run().run, results: [] }), undefined);
  assert.equal(pickRun({ run: run().run, repository: {}, results: [] })?.results.length, 0);
});

test('a percentage threshold is typed as a percentage and kept unambiguous in the URL', () => {
  assert.equal(fieldToThreshold('hit5', '50'), '50%');
  assert.equal(fieldToThreshold('recall5', ' 74,5 % '), '74.5%');
  assert.equal(fieldToThreshold('mrr', '0,5'), '0.5');
  assert.equal(fieldToThreshold('mrr', '0.'), '0', 'half typed');
  assert.equal(fieldToThreshold('mrr', ''), null);
  assert.equal(fieldToThreshold('mrr', 'abc'), 'abc', 'kept, so that it can be reported');
  assert.deepEqual(thresholdOf('hit5', '50%'), { value: 0.5, error: null });
  // A bare number is a fraction, as in the links that show the misses.
  assert.deepEqual(thresholdOf('hit5', '1'), { value: 1, error: null });
  assert.deepEqual(thresholdOf('mrr', null), { value: null, error: null });
  assert.equal(thresholdToField('hit5', '50%'), '50');
  assert.equal(thresholdToField('hit5', '1'), '100');
  assert.equal(thresholdToField('recall5', '0.745'), '74.5');
  assert.equal(thresholdToField('mrr', '0.5'), '0.5');
  assert.equal(thresholdToField('hit5', 'abc'), 'abc');
  assert.equal(thresholdToField('mrr', null), '');
});

test('an unusable threshold is an error, not no filter in silence', () => {
  for (const raw of ['abc', '150%', '-1', '50']) {
    const { value, error } = thresholdOf('hit5', raw);
    assert.equal(value, null, raw);
    assert.match(error!, /0 to 100/, raw);
  }
  for (const raw of ['50', '1.5', '50%', 'x']) assert.match(thresholdOf('faithfulness', raw).error!, /0 to 1\./, raw);
});

test('coverage comes from what the run stored', () => {
  const full = run({ exampleCount: 50, summary: { completed: 40, failed: 10, unscored: 3, judge: { count: 39 } } });
  assert.deepEqual(coverageOf(full.run), { total: 50, completed: 40, failed: 10, unscored: 3, judged: 39 });
  // Unfinished, or stored before these counts existed: unknown, which is not zero.
  const unfinished = run({ exampleCount: 50, summary: null });
  assert.deepEqual(coverageOf(unfinished.run), { total: 50, completed: undefined, failed: undefined, unscored: undefined, judged: undefined });
  // A retrieval run is stored only when every question ran.
  const retrieval = run({ config: { kind: 'retrieval' }, exampleCount: 50, summary: { completed: 50, unscored: 0 } });
  assert.equal(coverageOf(retrieval.run).failed, undefined);
});

test('runs that cover different numbers of questions say so', () => {
  const covering = (completed: number | undefined, judged = completed) =>
    run({ exampleCount: 50, summary: completed === undefined ? null : { completed, judge: { count: judged } } });
  assert.doesNotMatch(differences([covering(50), covering(50)]).join(' '), /number/i);
  assert.match(differences([covering(50), covering(40)]).join(' '), /different numbers of questions/i);
  assert.match(differences([covering(50), covering(undefined)]).join(' '), /different numbers of questions/i);
  assert.match(differences([covering(50, 50), covering(50, 45)]).join(' '), /judge scored a different number/i);
});

test('runs with as many unscored questions apart do not cover the same set', () => {
  const scored = (unscored: number | undefined) =>
    run({ exampleCount: 50, summary: { completed: 50, ...(unscored === undefined ? {} : { unscored }) } });
  assert.match(differences([scored(0), scored(3)]).join(' '), /different numbers of questions/i);
  assert.doesNotMatch(differences([scored(3), scored(3)]).join(' '), /different numbers/i);
  // An old run did not count them, which is not a known difference.
  assert.doesNotMatch(differences([scored(0), scored(undefined)]).join(' '), /different numbers/i);
});

test('coverage is one short line that names only what matters', () => {
  const text = (summary: unknown, config: unknown = { kind: 'agent' }) =>
    coverageText(run({ config, exampleCount: 50, summary }).run);
  assert.equal(text({ completed: 50, failed: 0, unscored: 0 }), '50 questions');
  assert.equal(text({ completed: 40, failed: 10, unscored: 0 }), '40 of 50 questions, 10 failed');
  assert.equal(text({ completed: 50, failed: 0, unscored: 3 }), '50 questions, 3 unscored');
  assert.equal(text({ completed: 50, failed: 0 }), '50 questions, unscored unknown');
  assert.equal(text(null), 'unknown of 50 questions, failures unknown, unscored unknown');
  assert.equal(text({ completed: 50, unscored: 0 }, { kind: 'retrieval' }), '50 questions');
  assert.equal(coverageText(run({ summary: { completed: 1, failed: 0, unscored: 0 } }).run), '1 of unknown questions');
});

test('the figures, the misses and the threshold follow k', () => {
  const stored = { hit_rate_at_k: { 1: 0, 5: 1 }, recall_at_k: { 1: 0, 5: 0.5 }, mrr: 0.5 };
  const questions = [{ result: { id: 'r', retrievalMetrics: stored }, example: { id: 'e', question: 'q' } }];
  assert.equal(questionValues(questions[0].result).hit5, 1);
  assert.equal(questionValues(questions[0].result, 1).hit5, 0);
  assert.equal(questionValues(questions[0].result, 3).hit5, undefined);
  assert.equal(runValues({ retrieval: { ...stored, count: 1 } }, 1).recall5, 0);
  assert.equal(tally(questions, 1).misses, 1);
  assert.equal(tally(questions).misses, 0);
  assert.equal(filterQuestions(questions, { q: '', metric: 'hit5', below: 1 }, 1).length, 1);
  assert.equal(filterQuestions(questions, { q: '', metric: 'hit5', below: 1 }).length, 0);
  assert.equal(metricLabel('hit5', 3), 'Hit rate at 3');
  assert.equal(metricLabel('mrr', 3), 'MRR');
  assert.match(metricHint('recall5', 10), /top 10/);
  assert.equal(storedName('hit5', new Set(['current']), 1), 'Stored as hit_rate_at_k[1].');
});

test('k and the compared run are kept in the URL, and 5 is the default', () => {
  const view = readView(new URLSearchParams('k=3&vs=abc'));
  assert.equal(view.k, 3);
  assert.equal(view.vs, 'abc');
  assert.equal(viewQuery(view), '?k=3&vs=abc');
  assert.equal(readView(new URLSearchParams('k=5')).k, null);
  assert.equal(readView(new URLSearchParams('k=7')).k, null);
});

test('hit rate and recall above the top-k of a retrieval run are not values', () => {
  const stored = { hit_rate_at_k: { 5: 1, 10: 1 }, recall_at_k: { 5: 0.5, 10: 0.5 }, mrr: 0.5 };
  const result = { id: 'r', retrievalMetrics: stored };
  assert.deepEqual(questionValues(result, 10, 5), { mrr: 0.5 });
  assert.deepEqual(runValues({ retrieval: { ...stored, count: 1 } }, 5, 3), { mrr: 0.5 });
  assert.equal(questionValues(result, 5, 5).hit5, 1);
  assert.equal(questionValues(result, 10).hit5, 1);
  assert.equal(topKOf({ config: { kind: 'retrieval', topK: 5 } }), 5);
  assert.equal(topKOf({ config: { kind: 'retrieval' } }), undefined);
  // An agent run searches several times, so its joined ranking can be longer than one top-k.
  assert.equal(topKOf({ config: { kind: 'agent', topK: 5 } }), undefined);
});
