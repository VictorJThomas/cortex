// Single source of truth for Anthropic token pricing across the eval runner,
// the daily-cap recorder, and the web cost UI. Prices are USD per million tokens.
export const PRICING = {
  'claude-sonnet-4-6': { in: 3, cachedIn: 0.3, out: 15 },
  // DeepSeek V4 Flash via opencode zen. opencode is prepaid (returns cost:"0"),
  // so these are estimate-only for the footer/cap. Cache-miss / cache-hit / output.
  'deepseek-v4-flash': { in: 0.27, cachedIn: 0.07, out: 1.1 },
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
 * IMPORTANT: Anthropic's `usage.input_tokens` ALREADY EXCLUDES cache-read
 * tokens — they are billed separately at the cached rate. Do NOT subtract
 * `cacheReadTokens` from `inputTokens`. (Matches the historical eval runner.)
 */
export function computeCost(
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
  model: PricingModel = 'claude-sonnet-4-6',
): number {
  const p = PRICING[model];
  return (
    (inputTokens / 1e6) * p.in +
    (cacheReadTokens / 1e6) * p.cachedIn +
    (outputTokens / 1e6) * p.out
  );
}

export function formatCost(usd: number): string {
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
}
