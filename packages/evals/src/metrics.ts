import { readRetrievalMetrics, scoreRanking, type RetrievalScores } from '@cortex/shared/eval-metrics';
import type { Gold, UnresolvedAnchor } from './anchors';

export * from '@cortex/shared/eval-metrics';

/** What eval_results.retrieval_metrics holds. An unscored question has no score keys. */
export type RetrievalMetrics = Partial<RetrievalScores> & {
  anchor_count: number;
  unresolved_anchors: UnresolvedAnchor[];
  missing_chunk_ids: string[];
};

/** The counts both kinds of run summary carry next to their means. */
export function countUnscored(stored: readonly unknown[]) {
  return {
    unscored: stored.filter((row) => readRetrievalMetrics(row) === null).length,
    unresolved_anchors: stored.reduce<number>(
      (sum, row) => sum + ((row as Partial<RetrievalMetrics> | null)?.unresolved_anchors?.length ?? 0), 0,
    ),
  };
}

export function computeRetrievalMetrics(
  retrievedChunkIds: string[],
  retrievedFiles: string[], // file_path for each retrieved chunk in order
  gold: Gold,
): RetrievalMetrics {
  const base = {
    anchor_count: gold.targets.length,
    unresolved_anchors: gold.unresolved,
    missing_chunk_ids: gold.missingChunkIds,
  };
  if (gold.targets.length === 0) return base;

  const ranking = retrievedChunkIds.map((id) => gold.targets.flatMap((ids, anchor) => (ids.has(id) ? [anchor] : [])));
  const goldenFiles = new Set(gold.files);
  return {
    ...base,
    ...scoreRanking(ranking, gold.targets.length),
    // File-level fallback: useful when chunk ids have drifted but file paths haven't
    file_recall_at_5: retrievedFiles.slice(0, 5).some((f) => goldenFiles.has(f)) ? 1 : 0,
  };
}
