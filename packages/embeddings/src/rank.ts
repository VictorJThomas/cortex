/** The order of results. Pure, so that packing a result list can restore it without a database. */
import type { Evidence } from './retrieval';

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Equal scores are ordered by place, which unlike an id survives a re-index.
export function fusedOrder(a: Evidence, b: Evidence): number {
  return b.provenance.rrf - a.provenance.rrf
    || compare(a.path, b.path)
    || a.startLine - b.startLine
    || a.part - b.part
    || compare(a.sourceId, b.sourceId)
    || compare(a.chunkId, b.chunkId);
}

/**
 * The mix rule for a list that could only be reranked in part (sources with embeddings
 * disabled are never sent): the places that reranked items hold in the fused order are
 * filled by those items in rerank order, and every other item stays where it is, so no
 * rerank score is ever compared with a fused one.
 */
export function withReranked<T>(fused: readonly T[], isReranked: (item: T) => boolean, ranked: readonly T[]): T[] {
  let next = 0;
  return fused.map((item) => (isReranked(item) ? ranked[next++] : item));
}
