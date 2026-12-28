/** A strategy is a settings object (02-target-architecture.md section 5.4). */
export type Strategy = {
  name: string;
  /** Passed to retrieve(). */
  retrieve: { topK: number; candidates: number };
  /** Below every one of these that applies, a result is dropped. */
  floor: { rerank: number; similarity: number; terms: number };
  /** At or above, a result is shown as strong. */
  strong: { rerank: number; similarity: number; termShare: number };
  maxPerFile: number;
  /** Of the budget, per project, when two or more have results and the user named none. Null for no limit. */
  projectShare: number | null;
  /** How many of the items that did not fit are listed in the text. */
  maxPointers: number;
};

export const DEFAULT_BUDGET_TOKENS = 6000;
export const MAX_BUDGET_TOKENS = 15_000;
// Room for the header, the notes and the footer at their longest.
export const MIN_BUDGET_TOKENS = 1000;

export const REUSE: Strategy = {
  name: 'reuse',
  retrieve: { topK: 40, candidates: 40 },
  // Provisional: the retrieval benchmark (T18) chooses these from the development questions.
  floor: { rerank: 0.3, similarity: 0.35, terms: 2 },
  strong: { rerank: 0.6, similarity: 0.6, termShare: 0.5 },
  maxPerFile: 2,
  projectShare: 0.4,
  maxPointers: 10,
};

export const STRATEGIES = { reuse: REUSE };
export type StrategyName = keyof typeof STRATEGIES;
