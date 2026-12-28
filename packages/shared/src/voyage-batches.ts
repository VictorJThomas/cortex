// What one embedding request to Voyage may hold. The indexer cuts its batches with this and the
// client does too, so a batch of the indexer is sent as one request.

// Voyage publishes no per-request token limit for voyage-code-4; 120k is the lowest it lists
// for a comparable model. estimateTokens is only an estimate, so we pack to a lower budget
// for headroom and the client splits a batch that still runs over the real limit.
const MAX_BATCH_TOKENS = 100_000;
const MAX_BATCH_SIZE = 128;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

export function packBatches(
  texts: string[],
  maxTokens = MAX_BATCH_TOKENS,
  maxSize = MAX_BATCH_SIZE,
): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;

  for (const text of texts) {
    const t = estimateTokens(text);
    if (current.length > 0 && (currentTokens + t > maxTokens || current.length >= maxSize)) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(text);
    currentTokens += t;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
