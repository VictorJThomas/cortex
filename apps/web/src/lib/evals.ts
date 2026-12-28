// What the eval pages read from stored runs. Pure, so it is tested here. A value the data
// does not hold stays undefined all the way to the screen: it is never turned into 0.
import { EVAL_KS, readRetrievalMetrics, runKind, type EvalK, type RankedResult } from '@cortex/shared/eval-metrics';
import { evidenceId, type Evidence } from './evidence';
import type { RepoName } from './repo';

type Judge = { faithfulness?: number; relevance?: number; citation_accuracy?: number };

export type Run = {
  id: string;
  name: string;
  config?: unknown;
  startedAt: string;
  finishedAt?: string | null;
  gitSha?: string | null;
  exampleCount?: number | null;
  summary?: unknown;
};

export type RunRow = { run: Run; dataset: { id: string; name: string }; repo: RepoName & { id: string } };

export type Question = {
  result: { id: string; retrievalMetrics?: unknown; judgeScores?: Judge | null; latencyMs?: number | null; costUsd?: number | null };
  example: { id: string; question: string; difficulty?: string | null };
};

export type Repository = RepoName & { id: string; defaultBranch: string | null };

export type RunData = { run: Run; repository: Repository; results: Question[] };

export type QuestionData = {
  run: Run;
  result: Question['result'] & { answer?: string | null; trace?: unknown };
  example: Question['example'];
  repository: Repository;
};

const object = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const isRun = (value: unknown) => typeof object(value).id === 'string' && typeof object(value).startedAt === 'string';

const isQuestion = (value: unknown) =>
  typeof object(object(value).result).id === 'string' && typeof object(object(value).example).question === 'string';

export function pickRuns(body: unknown): RunRow[] | undefined {
  const runs = object(body).runs;
  return Array.isArray(runs) && runs.every((row) => isRun(object(row).run) && object(row).repo && object(row).dataset)
    ? (runs as RunRow[])
    : undefined;
}

export function pickRun(body: unknown): RunData | undefined {
  const { run, repository, results } = object(body);
  return isRun(run) && repository && Array.isArray(results) && results.every(isQuestion) ? (body as RunData) : undefined;
}

export function pickQuestion(body: unknown): QuestionData | undefined {
  return isRun(object(body).run) && isQuestion(body) && object(body).repository ? (body as QuestionData) : undefined;
}

// ── Metrics ─────────────────────────────────────────────────────────────────

// The keys ending in 5 are what links already hold; the run page can read them at another k.
export const METRICS = {
  hit5: { label: 'Hit rate at 5', hint: '1 when any expected passage is in the top 5 results.' },
  recall5: { label: 'Recall at 5', hint: 'Share of the expected passages found in the top 5 results.' },
  mrr: { label: 'MRR', hint: '1 divided by the rank of the first relevant result, 0 when there is none.' },
  faithfulness: { label: 'Faithfulness', hint: 'Judge score from 0 to 1.' },
  relevance: { label: 'Relevance', hint: 'Judge score from 0 to 1.' },
  citation: { label: 'Citation accuracy', hint: 'Judge score from 0 to 1.' },
  p50: { label: 'Latency p50', hint: 'Median time per question.' },
  p95: { label: 'Latency p95', hint: '95th percentile time per question.' },
  latency: { label: 'Latency', hint: 'Time taken by this question.' },
  cost: { label: 'Cost per question', hint: 'As recorded by the run.' },
} as const;

export type MetricKey = keyof typeof METRICS;
export type Values = Partial<Record<MetricKey, number>>;

const METRIC_KEYS = Object.keys(METRICS) as MetricKey[];
const isMetric = (value: string): value is MetricKey => (METRIC_KEYS as string[]).includes(value);

/** The k of the figures when the URL names none. */
export const DEFAULT_K: EvalK = 5;

const atOtherK = (metric: MetricKey, k: EvalK) => k !== DEFAULT_K && (metric === 'hit5' || metric === 'recall5');

export const metricLabel = (metric: MetricKey, k: EvalK = DEFAULT_K): string =>
  atOtherK(metric, k) ? METRICS[metric].label.replace('5', String(k)) : METRICS[metric].label;

export const metricHint = (metric: MetricKey, k: EvalK = DEFAULT_K): string =>
  atOtherK(metric, k) ? METRICS[metric].hint.replace('top 5', `top ${k}`) : METRICS[metric].hint;

export type Scoring = 'current' | 'old';

/** Which names the run was stored with. Every run stored since the current scoring names its kind. */
export function scoringOf(run: Pick<Run, 'config' | 'summary'>): Scoring {
  const retrieval = object(object(run.summary).retrieval);
  if (retrieval.hit_rate_at_k) return 'current';
  if ('recall_at_5_mean' in retrieval || 'mrr_mean' in retrieval) return 'old';
  return object(run.config).kind ? 'current' : 'old';
}

// [current name, old name], at k = 5. The old names were swapped: "recall" meant any found.
const STORED: Partial<Record<MetricKey, [string, string]>> = {
  hit5: ['hit_rate_at_k[5]', 'recall_at_5'],
  recall5: ['recall_at_k[5]', 'hit_at_5'],
  mrr: ['mrr', 'mrr'],
  faithfulness: ['faithfulness', 'faithfulness'],
  relevance: ['relevance', 'relevance'],
  citation: ['citation_accuracy', 'citation_accuracy'],
};

/** The name in the database, for the runs on screen. */
export function storedName(metric: MetricKey, scorings: ReadonlySet<Scoring>, k: EvalK = DEFAULT_K): string {
  const names = STORED[metric];
  if (!names) return '';
  const [now, old] = atOtherK(metric, k) ? names.map((name) => name.replace('5', String(k))) : names;
  if (!scorings.has('old')) return `Stored as ${now}.`;
  if (now === old) return `Stored as ${now}.`;
  return scorings.has('current')
    ? `Stored as ${now}, and as ${old} in runs with the older scoring.`
    : `Stored as ${old}.`;
}

const put = (out: Values, key: MetricKey, value: unknown) => {
  if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
};

/** The results a retrieval run kept per question; undefined when it did not store that. */
export function topKOf(run: Pick<Run, 'config'>): number | undefined {
  const { topK } = object(run.config);
  return runKind(run.config) === 'retrieval' && typeof topK === 'number' && topK > 0 ? topK : undefined;
}

function retrievalValues(out: Values, stored: unknown, k: EvalK, topK = Infinity) {
  const scores = readRetrievalMetrics(stored);
  // Above the run's top-k the stored value is over a cut-off ranking, not a measure at k.
  if (k <= topK) {
    put(out, 'hit5', scores?.hit_rate_at_k[k]);
    put(out, 'recall5', scores?.recall_at_k[k]);
  }
  put(out, 'mrr', scores?.mrr);
}

export function runValues(summary: unknown, k: EvalK = DEFAULT_K, topK?: number): Values {
  const s = object(summary);
  const out: Values = {};
  // With no scored question, or none judged, the stored means are zeros that mean nothing.
  if (object(s.retrieval).count !== 0) retrievalValues(out, s.retrieval, k, topK);
  const judge = object(s.judge);
  if (judge.count !== 0) {
    put(out, 'faithfulness', judge.faithfulness_mean);
    put(out, 'relevance', judge.relevance_mean);
    put(out, 'citation', judge.citation_accuracy_mean);
  }
  put(out, 'p50', s.latency_p50_ms);
  put(out, 'p95', s.latency_p95_ms);
  put(out, 'cost', s.cost_per_query_usd);
  return out;
}

/**
 * How much of its question set a run's means are over. Undefined is what the run did not
 * store: unfinished runs have no summary, and old ones counted less.
 */
export function coverageOf(run: Run) {
  const s = object(run.summary);
  const count = (value: unknown) => (typeof value === 'number' ? value : undefined);
  return {
    total: count(run.exampleCount),
    completed: count(s.completed),
    failed: count(s.failed),
    unscored: count(s.unscored),
    judged: count(object(s.judge).count),
  };
}

/** The coverage in a few words: what is incomplete or unknown, and no more. */
export function coverageText(run: Run): string {
  const { total, completed, failed, unscored } = coverageOf(run);
  const questions = completed !== undefined && completed === total ? `${total}` : `${completed ?? 'unknown'} of ${total ?? 'unknown'}`;
  const parts = [`${questions} ${total === 1 ? 'question' : 'questions'}`];
  // A retrieval run is stored only when every question ran.
  if (runKind(run.config) === 'agent' && failed !== 0) parts.push(failed === undefined ? 'failures unknown' : `${failed} failed`);
  if (unscored !== 0) parts.push(unscored === undefined ? 'unscored unknown' : `${unscored} unscored`);
  return parts.join(', ');
}

export function questionValues(result: Question['result'], k: EvalK = DEFAULT_K, topK?: number): Values {
  const out: Values = {};
  retrievalValues(out, result.retrievalMetrics, k, topK);
  put(out, 'faithfulness', result.judgeScores?.faithfulness);
  put(out, 'relevance', result.judgeScores?.relevance);
  put(out, 'citation', result.judgeScores?.citation_accuracy);
  put(out, 'latency', result.latencyMs);
  put(out, 'cost', result.costUsd);
  return out;
}

export function formatMetric(metric: MetricKey, value: number | undefined): string | null {
  if (value === undefined) return null;
  if (metric === 'hit5' || metric === 'recall5') return `${(value * 100).toFixed(1)}%`;
  if (metric === 'mrr') return value.toFixed(3);
  if (metric === 'p50' || metric === 'p95' || metric === 'latency') {
    return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
  }
  // Four places: formatCost would show most questions of a cheap model as "<$0.01".
  if (metric === 'cost') return `$${value.toFixed(4)}`;
  return value.toFixed(2);
}

export function metricsPresent(rows: Values[]): MetricKey[] {
  return METRIC_KEYS.filter((key) => rows.some((row) => row[key] !== undefined));
}

/** What the run stored about gold it could not use; null when it stored nothing about it. */
export function unresolvedOf(retrievalMetrics: unknown) {
  const { unresolved_anchors: anchors, missing_chunk_ids: missing } = object(retrievalMetrics);
  if (!Array.isArray(anchors)) return null;
  return {
    anchors: anchors as { path: string; quote: string; reason?: string }[],
    missingChunks: Array.isArray(missing) ? missing.length : 0,
  };
}

// ── Runs side by side ───────────────────────────────────────────────────────

/** What makes the listed runs not comparable, in sentences. */
export function differences(rows: RunRow[]): string[] {
  const distinct = (pick: (row: RunRow) => unknown) => new Set(rows.map(pick).filter((v) => v !== undefined)).size;
  const notes: string[] = [];
  if (distinct((r) => runKind(r.run.config)) > 1) {
    notes.push('Agent and retrieval runs are listed together. An agent run ranks the results of all its searches in the order they arrived; a retrieval run ranks one search.');
  }
  const scorings = new Set(rows.map((r) => scoringOf(r.run)));
  if (scorings.has('old') && scorings.has('current')) {
    notes.push('Some runs use the older scoring, which counted chunks instead of passages and scored questions without expected passages as misses.');
  }
  if (distinct((r) => r.dataset.id) > 1) notes.push('The runs use different question sets.');
  const covered = rows.map((r) => coverageOf(r.run));
  const completion = new Set(covered.map((c) => `${c.completed ?? 'unknown'} of ${c.total ?? 'unknown'}`));
  // An old run did not count its unscored questions, so only counts that are known can differ.
  const unscored = new Set(covered.map((c) => c.unscored).filter((n) => n !== undefined));
  if (completion.size > 1 || unscored.size > 1) {
    notes.push('The runs cover different numbers of questions, so their means are not over the same set.');
  }
  if (new Set(covered.map((c) => c.judged).filter((n) => n !== undefined && n > 0)).size > 1) {
    notes.push('The judge scored a different number of answers in these runs.');
  }
  if (distinct((r) => (runKind(r.run.config) === 'agent' ? object(r.run.config).agentModel : undefined)) > 1) {
    notes.push('The agent runs use different models.');
  }
  const retrievalSetups = distinct((r) => {
    const c = object(r.run.config);
    return runKind(c) === 'retrieval' ? `${c.mode} ${c.topK}` : undefined;
  });
  if (retrievalSetups > 1) notes.push('The retrieval runs use different search settings.');
  const oldHybrid = rows.some((r) => {
    const c = object(r.run.config);
    return scoringOf(r.run) === 'old' && (c.retrievalMode === 'hybrid' || c.mode === 'hybrid');
  });
  if (oldHybrid) {
    notes.push('A run with the older scoring was configured as "hybrid", which then meant full-text and vector search. It now means BM25 and vector search.');
  }
  return notes;
}

// ── Sorting and filtering ───────────────────────────────────────────────────

export type Direction = 'asc' | 'desc';

/** Rows without a value go last in both directions; equal ones keep their order. */
export function sortBy<T>(rows: T[], value: (row: T) => number | string | undefined, dir: Direction): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
    return sign * (typeof x === 'string' ? x.localeCompare(String(y)) : x - Number(y));
  });
}

export function tally(questions: Question[], k: EvalK = DEFAULT_K) {
  const hits = questions.map((q) => questionValues(q.result, k).hit5);
  return {
    total: questions.length,
    hits: hits.filter((h) => h !== undefined && h > 0).length,
    misses: hits.filter((h) => h === 0).length,
    unscored: questions.filter((q) => readRetrievalMetrics(q.result.retrievalMetrics) === null).length,
  };
}

/** The threshold applies once a metric and a number are both set. A question without the value never passes it. */
export function filterQuestions(
  questions: Question[],
  f: Pick<View, 'q' | 'metric'> & { below: number | null },
  k: EvalK = DEFAULT_K,
): Question[] {
  const needle = f.q.trim().toLowerCase();
  return questions.filter((item) => {
    if (needle && !item.example.question.toLowerCase().includes(needle)) return false;
    if (!f.metric || f.below === null) return true;
    const value = questionValues(item.result, k)[f.metric];
    return value !== undefined && value < f.below;
  });
}

export const matchCount = (shown: number, total: number) => `${shown} of ${total} ${total === 1 ? 'question' : 'questions'}`;

// ── The threshold ───────────────────────────────────────────────────────────

// In the URL a bare number is a fraction and one ending in % is a percentage. What
// cannot be read is kept as typed, so that it can be reported.

export const isPercent = (metric: MetricKey) => metric === 'hit5' || metric === 'recall5';

const NUMBER = /^(\d+([.,]\d*)?|[.,]\d+)$/;
const toNumber = (text: string) => (NUMBER.test(text) ? Number(text.replace(',', '.')) : null);
// Drops the noise of multiplying or dividing by 100.
const round = (n: number) => Number(n.toFixed(8));

export function thresholdOf(metric: MetricKey, raw: string | null): { value: number | null; error: string | null } {
  if (raw === null) return { value: null, error: null };
  const percent = raw.endsWith('%');
  const n = toNumber(percent ? raw.slice(0, -1) : raw);
  const value = n === null ? null : percent ? round(n / 100) : n;
  if (value !== null && value <= 1 && (!percent || isPercent(metric))) return { value, error: null };
  return { value: null, error: isPercent(metric) ? 'Enter a percentage from 0 to 100.' : 'Enter a number from 0 to 1.' };
}

/** What the URL holds for the text in the box. */
export function fieldToThreshold(metric: MetricKey, text: string): string | null {
  const typed = text.trim();
  if (!typed) return null;
  const percent = isPercent(metric);
  const n = toNumber(percent ? typed.replace(/\s*%$/, '') : typed);
  return n === null ? typed : percent ? `${n}%` : String(n);
}

/** What the box shows for the URL. */
export function thresholdToField(metric: MetricKey, raw: string | null): string {
  if (raw === null) return '';
  if (!isPercent(metric)) return raw;
  if (raw.endsWith('%')) return raw.slice(0, -1);
  const fraction = toNumber(raw);
  return fraction === null ? raw : String(round(fraction * 100));
}

// ── The view in the URL ─────────────────────────────────────────────────────

/** `sort` is a metric key or a column of the table that shows it. */
export type View = {
  q: string;
  metric: MetricKey | null;
  below: string | null;
  sort: string | null;
  dir: Direction;
  repo: string | null;
  /** Null is the default, 5. */
  k: EvalK | null;
  /** The run whose curve is drawn beside this one. */
  vs: string | null;
};

const COLUMNS = ['name', 'date', 'question'];

export function readView(params: { get(key: string): string | null }): View {
  const metric = params.get('metric') ?? '';
  const sort = params.get('sort') ?? '';
  return {
    q: params.get('q') ?? '',
    metric: isMetric(metric) ? metric : null,
    below: params.get('below') || null,
    sort: isMetric(sort) || COLUMNS.includes(sort) ? sort : null,
    dir: params.get('dir') === 'asc' ? 'asc' : 'desc',
    repo: params.get('repo'),
    k: EVAL_KS.find((k) => k !== DEFAULT_K && String(k) === params.get('k')) ?? null,
    vs: params.get('vs') || null,
  };
}

export function viewQuery(view: View): string {
  const params = new URLSearchParams();
  if (view.q) params.set('q', view.q);
  if (view.metric) params.set('metric', view.metric);
  if (view.below !== null) params.set('below', view.below);
  if (view.sort) {
    params.set('sort', view.sort);
    params.set('dir', view.dir);
  }
  if (view.repo) params.set('repo', view.repo);
  if (view.k) params.set('k', String(view.k));
  if (view.vs) params.set('vs', view.vs);
  const query = params.toString();
  return query && `?${query}`;
}

// ── A retrieval run's ranking ───────────────────────────────────────────────

/** The stored ranking as ranges the source pane can show. It holds no score and no text. */
export function rankingEvidence(trace: unknown): { rank: number; relevant: boolean; evidence: Evidence }[] {
  if (!Array.isArray(trace)) return [];
  return trace
    .filter((r): r is RankedResult => typeof r?.path === 'string' && typeof r.startLine === 'number' && typeof r.endLine === 'number')
    .map((r, i) => ({
      rank: i + 1,
      relevant: r.relevant === true,
      evidence: {
        id: evidenceId(r.path, r.startLine, r.endLine), path: r.path, startLine: r.startLine, endLine: r.endLine,
        symbol: null, symbolKind: null, read: false, hits: [],
      },
    }));
}
