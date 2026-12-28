import { VoyageClient, EMBED_MODEL, type VoyageUsage } from '@cortex/embeddings';
import type { Embedder } from '@cortex/indexer/sync';
import type { Logger } from '@cortex/shared/logger';
import { voyageCost } from '@cortex/shared/pricing';

export function voyageEmbedder(onUsage?: (usage: VoyageUsage) => void): Embedder {
  const voyage = new VoyageClient(process.env.VOYAGE_API_KEY!);
  return {
    model: EMBED_MODEL,
    embed: (texts, confirm) => voyage.embed(texts, 'document', { beforeRequest: confirm, onUsage }),
  };
}

/**
 * Runs one job with an embedder of its own and logs what Voyage counted for it, when the job
 * ends either way. One request without a count makes the totals unknown: a sum of the others
 * would be too low. A job that stops before sending anything has not ended, it was not run.
 */
export async function withEmbeddingUsage(log: Logger, run: (embedder: Embedder) => Promise<void>): Promise<void> {
  const used: VoyageUsage[] = [];
  let done = false;
  try {
    await run(voyageEmbedder((usage) => used.push(usage)));
    done = true;
  } finally {
    if (done || used.length) {
      // Priced once from the total, which adding up the price of each request would not equal.
      const tokens = used.reduce((sum, usage) => sum + (usage.tokens ?? NaN), 0);
      const known = !Number.isNaN(tokens);
      log.info({ tokens: known ? tokens : 'unknown', costUsd: known ? voyageCost(EMBED_MODEL, tokens) : 'unknown' }, 'embedding usage');
    }
  }
}
