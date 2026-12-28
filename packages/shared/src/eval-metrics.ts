// Retrieval metrics. Pure and free of imports, so the web app can use them too.
//
// A ranking is one entry per result, in rank order, listing the anchors (passages that
// should be found) that the result covers. Scores count anchors, not chunks.

export const EVAL_KS = [1, 3, 5, 10] as const;
export type EvalK = (typeof EVAL_KS)[number];
/** A value per k. A k that was not measured is absent. */
export type AtK = Partial<Record<EvalK, number>>;
export type Ranking = readonly (readonly number[])[];

export type RetrievalScores = {
  hit_rate_at_k: AtK; // 1 if any anchor is found in the top k
  recall_at_k: AtK; // share of the anchors found in the top k
  precision_at_k: AtK; // share of the top k results that are relevant
  ndcg_at_k: AtK; // binary gain per result that finds a new anchor
  mrr: number | null;
  file_recall_at_5: number | null;
};

export type RetrievalSummary = RetrievalScores & { count: number };

/** One entry of a retrieval run's stored ranking. */
export type RankedResult = { path: string; startLine: number; endLine: number; relevant: boolean };

export type RunKind = 'retrieval' | 'agent';

/** Only retrieval runs hold one ranking per question. Runs stored before the kind existed are agent runs. */
export function runKind(config: unknown): RunKind {
  return (config as { kind?: unknown } | null | undefined)?.kind === 'retrieval' ? 'retrieval' : 'agent';
}

const found = (ranking: Ranking, k: number) => new Set(ranking.slice(0, k).flat()).size;

export function hitRateAtK(ranking: Ranking, anchorCount: number, k: number): number {
  return anchorCount > 0 && found(ranking, k) > 0 ? 1 : 0;
}

export function recallAtK(ranking: Ranking, anchorCount: number, k: number): number {
  return anchorCount > 0 ? found(ranking, k) / anchorCount : 0;
}

export function precisionAtK(ranking: Ranking, k: number): number {
  return ranking.slice(0, k).filter((anchors) => anchors.length > 0).length / k;
}

/**
 * The ideal ranking has one new anchor per result, so a result that covers two anchors
 * scores below 1 even at rank 1.
 */
export function ndcgAtK(ranking: Ranking, anchorCount: number, k: number): number {
  const discount = (rank: number) => 1 / Math.log2(rank + 2);
  const seen = new Set<number>();
  let gain = 0;
  ranking.slice(0, k).forEach((anchors, rank) => {
    if (anchors.some((a) => !seen.has(a))) gain += discount(rank);
    for (const a of anchors) seen.add(a);
  });
  let ideal = 0;
  for (let rank = 0; rank < Math.min(anchorCount, k); rank++) ideal += discount(rank);
  return ideal > 0 ? gain / ideal : 0;
}

export function mrr(ranking: Ranking): number {
  const first = ranking.findIndex((anchors) => anchors.length > 0);
  return first === -1 ? 0 : 1 / (first + 1);
}

export function scoreRanking(ranking: Ranking, anchorCount: number): Omit<RetrievalScores, 'file_recall_at_5'> {
  const atK = (metric: (k: number) => number): AtK => Object.fromEntries(EVAL_KS.map((k) => [k, metric(k)]));
  return {
    hit_rate_at_k: atK((k) => hitRateAtK(ranking, anchorCount, k)),
    recall_at_k: atK((k) => recallAtK(ranking, anchorCount, k)),
    precision_at_k: atK((k) => precisionAtK(ranking, k)),
    ndcg_at_k: atK((k) => ndcgAtK(ranking, anchorCount, k)),
    mrr: mrr(ranking),
  };
}

/**
 * Reads stored per-question or summary metrics, old or new, without rewriting them.
 * Returns null when the question was not scored.
 */
export function readRetrievalMetrics(stored: unknown): RetrievalScores | null {
  if (typeof stored !== 'object' || stored === null) return null;
  const row = stored as Record<string, unknown>;
  if (row.hit_rate_at_k) {
    const s = row as unknown as RetrievalScores;
    return {
      hit_rate_at_k: s.hit_rate_at_k,
      recall_at_k: s.recall_at_k,
      precision_at_k: s.precision_at_k,
      ndcg_at_k: s.ndcg_at_k,
      mrr: s.mrr,
      file_recall_at_5: s.file_recall_at_5,
    };
  }
  // Old rows use the key as is, old summaries add "_mean".
  const num = (key: string) => {
    const value = row[key] ?? row[`${key}_mean`];
    return typeof value === 'number' ? value : undefined;
  };
  const atK = (name: string): AtK => {
    const out: AtK = {};
    for (const k of [5, 10] as const) {
      const value = num(`${name}_${k}`);
      if (value !== undefined) out[k] = value;
    }
    return out;
  };
  if (num('mrr') === undefined) return null;
  return {
    // The old names were swapped: "recall" meant any found, "hit" meant the share found.
    hit_rate_at_k: atK('recall_at'),
    recall_at_k: atK('hit_at'),
    precision_at_k: {},
    ndcg_at_k: {},
    mrr: num('mrr')!,
    file_recall_at_5: num('file_recall_at_5') ?? null,
  };
}

/** Means over the scored questions. A value that any of them lacks is left out. */
export function aggregateRetrievalMetrics(stored: readonly unknown[]): RetrievalSummary {
  const rows = stored.map(readRetrievalMetrics).filter((row) => row !== null);
  const mean = (values: (number | null | undefined)[]) =>
    values.length > 0 && values.every((v) => typeof v === 'number')
      ? (values as number[]).reduce((a, b) => a + b, 0) / values.length
      : null;
  const atK = (pick: (row: RetrievalScores) => AtK): AtK => {
    const out: AtK = {};
    for (const k of EVAL_KS) {
      const value = mean(rows.map((row) => pick(row)[k]));
      if (value !== null) out[k] = value;
    }
    return out;
  };
  return {
    count: rows.length,
    hit_rate_at_k: atK((r) => r.hit_rate_at_k),
    recall_at_k: atK((r) => r.recall_at_k),
    precision_at_k: atK((r) => r.precision_at_k),
    ndcg_at_k: atK((r) => r.ndcg_at_k),
    mrr: mean(rows.map((r) => r.mrr)),
    file_recall_at_5: mean(rows.map((r) => r.file_recall_at_5)),
  };
}
