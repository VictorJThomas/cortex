// Single source of truth for model pricing. The chat prices serve the eval runner, the
// daily-cap recorder and the web cost UI. Prices are USD per million tokens.
// Costs include cache writes from 2026-12-23. Costs stored before that date, and the
// figures recorded in README.md and docs/, do not; they are not recalculated.
import { EMBED_MODEL, PREVIOUS_EMBED_MODEL, RERANK_MODEL } from './voyage-models';

// List prices from https://docs.voyageai.com/docs/pricing, read 2026-12-23. A rerank is billed
// for (query tokens x documents) + the tokens of all documents. The previous model's price is the
// one ADR-014 records.
export const VOYAGE_USD_PER_MILLION_TOKENS = {
  [EMBED_MODEL]: 0.12,
  [RERANK_MODEL]: 0.05,
  [PREVIOUS_EMBED_MODEL]: 0.18,
} as const;

export type VoyageModel = keyof typeof VOYAGE_USD_PER_MILLION_TOKENS;

/** USD for the tokens Voyage reports (usage.total_tokens), at list price: free tokens are not counted. */
export function voyageCost(model: VoyageModel, tokens: number): number {
  return (tokens / 1e6) * VOYAGE_USD_PER_MILLION_TOKENS[model];
}

export const PRICING = {
  // cacheWrite is the 5-minute rate: the loops ask for `ephemeral` without a longer TTL.
  'claude-sonnet-4-6': { in: 3, cachedIn: 0.3, cacheWrite: 3.75, out: 15 },
  // DeepSeek V4 Flash via opencode zen. opencode is prepaid (returns cost:"0"),
  // so these are estimate-only for the footer/cap. Cache-miss / cache-hit / output.
  // It reports no cache writes.
  'deepseek-v4-flash': { in: 0.27, cachedIn: 0.07, cacheWrite: 0.27, out: 1.1 },
} as const;

export type PricingModel = keyof typeof PRICING;

// Logical provider the client can pick, mapped to its model id (= pricing key).
export const PROVIDER_MODEL = {
  anthropic: 'claude-sonnet-4-6',
  deepseek: 'deepseek-v4-flash',
} as const satisfies Record<string, PricingModel>;

export type Provider = keyof typeof PROVIDER_MODEL;

// Resolve any stored model id (or null) to a known pricing key, default Claude.
export function pricingModelFor(model: string | null | undefined): PricingModel {
  return model && model in PRICING ? (model as PricingModel) : 'claude-sonnet-4-6';
}

/**
 * Compute the USD cost of a single turn.
 *
 * IMPORTANT: Anthropic's `usage.input_tokens` ALREADY EXCLUDES cache-read and
 * cache-write tokens — each is billed at its own rate. Do NOT subtract them from
 * `inputTokens`.
 */
export function computeCost(
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
  model: PricingModel,
  cacheWriteTokens: number,
): number {
  const p = PRICING[model];
  return (
    (inputTokens / 1e6) * p.in +
    (cacheReadTokens / 1e6) * p.cachedIn +
    (cacheWriteTokens / 1e6) * p.cacheWrite +
    (outputTokens / 1e6) * p.out
  );
}

export function formatCost(usd: number): string {
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
}
