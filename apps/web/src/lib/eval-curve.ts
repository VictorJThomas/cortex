// The metrics of a retrieval run at each k, as the curve and its table show them. The
// values are the stored ones: nothing is computed from the ranking here.
import { EVAL_KS, readRetrievalMetrics, runKind, type AtK, type EvalK } from '@cortex/shared/eval-metrics';
import { coverageText, topKOf, type Run, type RunRow } from './evals';
import { formatDay } from './format';

const CURVES = [
  ['hit_rate_at_k', 'Hit rate'],
  ['recall_at_k', 'Recall'],
  ['precision_at_k', 'Precision'],
  ['ndcg_at_k', 'nDCG'],
] as const;

export type CurveKey = (typeof CURVES)[number][0];

export type Curve = {
  /** The questions the means are over; undefined when the run did not store it. */
  count: number | undefined;
  /** The k with a value, in order. */
  ks: EvalK[];
  /** The k with a stored value above the run's top-k. They are not drawn or listed. */
  unmeasured: EvalK[];
  topK: number | undefined;
  /** Only the metrics with a value. */
  series: { key: CurveKey; label: string; values: AtK }[];
};

/**
 * Null when there is no curve to draw. An agent run has none: it joins the results of
 * several searches, so their order is not one ranking.
 */
export function curveOf(run: Pick<Run, 'config' | 'summary'>): Curve | null {
  if (runKind(run.config) !== 'retrieval') return null;
  const stored = (run.summary as { retrieval?: { count?: unknown } } | null | undefined)?.retrieval;
  // With no scored question the stored means say nothing.
  if (!stored || stored.count === 0) return null;
  const scores = readRetrievalMetrics(stored);
  if (!scores) return null;
  const topK = topKOf(run);
  const above = (k: EvalK) => topK !== undefined && k > topK;
  const all = CURVES.map(([key, label]) => ({ key, label, values: scores[key] ?? {} }));
  const has = (series: typeof all, k: EvalK) => series.some((s) => s.values[k] !== undefined);
  const unmeasured = EVAL_KS.filter((k) => above(k) && has(all, k));
  const series = all
    .map((s) => ({ ...s, values: Object.fromEntries(Object.entries(s.values).filter(([k]) => !above(Number(k) as EvalK))) as AtK }))
    .filter((s) => EVAL_KS.some((k) => s.values[k] !== undefined));
  const ks = EVAL_KS.filter((k) => has(series, k));
  const count = typeof stored.count === 'number' ? stored.count : undefined;
  return ks.length ? { count, ks, unmeasured, topK, series } : null;
}

const list = (items: (string | number)[], last: string) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}`;

export const cutOff = (topK: number) =>
  `the run retrieved ${topK} ${topK === 1 ? 'result' : 'results'} per question (top-k ${topK})`;

/** What the curve does not hold, in words, so that a gap is not read as zero. */
export function missingFrom(curve: Curve): string | null {
  const ks = EVAL_KS.filter((k) => !curve.ks.includes(k) && !curve.unmeasured.includes(k));
  const metrics = CURVES.filter(([key]) => !curve.series.some((s) => s.key === key)).map(([, label]) => label);
  const parts = [
    ...(curve.unmeasured.length
      ? [`Not measured at k = ${list(curve.unmeasured, 'and')}: ${cutOff(curve.topK!)}.`]
      : []),
    ...(ks.length ? [`No values at k = ${list(ks, 'and')}.`] : []),
    ...(metrics.length ? [`No ${list(metrics.map((m) => (m === 'nDCG' ? m : m.toLowerCase())), 'or')}.`] : []),
  ];
  return parts.join(' ') || null;
}

/** How many questions the means are over, and the run's coverage when that says more. */
export function meansOver(curve: Curve, run: Run): string {
  const count = `${curve.count ?? 'an unknown number of'} ${curve.count === 1 ? 'question' : 'questions'}`;
  const coverage = coverageText(run);
  if (coverage === count) return `means over ${count}`;
  // Old runs: the coverage already starts with the count.
  return coverage.startsWith(`${count}, `) ? `means over ${coverage}` : `means over ${count} (${coverage})`;
}

/** Lines that lie on each other hide one another, so they are named. */
export function coincidences(curve: Curve): string | null {
  const groups = new Map<string, string[]>();
  for (const s of curve.series) {
    const points = JSON.stringify(EVAL_KS.map((k) => s.values[k] ?? null));
    groups.set(points, [...(groups.get(points) ?? []), s.label]);
  }
  const sentences = [...groups.values()].filter((labels) => labels.length > 1).map((labels) => {
    const names = labels.map((label, i) => (i && label !== 'nDCG' ? label.toLowerCase() : label));
    return `${list(names, 'and')} are equal at every k, so their lines lie on each other.`;
  });
  return sentences.join(' ') || null;
}

/** A run's name in the compare list and in the legend, told apart from the others shown there. */
export function runLabel(run: Run, all: Run[]): { option: string; legend: string } {
  const date = (r: Run) => `${r.name}, ${formatDay(r.startedAt)}`;
  const time = (r: Run) => `${date(r)}, ${new Date(r.startedAt).toISOString().slice(11, 16)} UTC`;
  const shared = (by: (r: Run) => string) => all.some((r) => r.id !== run.id && by(r) === by(run));
  const option = !shared(date) ? date(run) : !shared(time) ? time(run) : `${time(run)} (${run.id.slice(0, 8)})`;
  return { option, legend: shared((r) => r.name) ? option : run.name };
}

/** The runs whose curve can be drawn beside this one. */
export const comparableRuns = (rows: RunRow[], runId: string): RunRow[] =>
  rows.filter((row) => row.run.id !== runId && curveOf(row.run) !== null);

/** Moves labels apart so that none overlaps, keeping their order and staying in [min, max]. */
export function spreadLabels(ys: number[], gap: number, min: number, max: number): number[] {
  const order = ys.map((_, i) => i).sort((a, b) => ys[a] - ys[b] || a - b);
  const out = [...ys];
  let floor = min;
  for (const i of order) {
    out[i] = Math.max(ys[i], floor);
    floor = out[i] + gap;
  }
  let ceiling = max;
  for (const i of order.reverse()) {
    out[i] = Math.min(out[i], ceiling);
    ceiling = out[i] - gap;
  }
  return out;
}
