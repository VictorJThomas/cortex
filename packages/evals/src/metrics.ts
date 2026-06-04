export type RetrievalMetrics = {
  recall_at_5: number;      // 1 if any golden chunk appears in top-5, else 0
  recall_at_10: number;     // 1 if any golden chunk appears in top-10, else 0
  hit_at_5: number;         // fraction of golden chunks in top-5 (e.g. 2/3 = 0.667)
  hit_at_10: number;        // fraction of golden chunks in top-10
  mrr: number;              // 1 / rank of first golden chunk (0 if none retrieved)
  golden_count: number;
  retrieved_golden_count_top10: number;
  file_recall_at_5: number; // fallback: 1 if any retrieved chunk shares a file with golden
};

export function computeRetrievalMetrics(
  retrievedChunkIds: string[],
  retrievedFiles: string[],   // file_path for each retrieved chunk in order
  goldenChunkIds: string[],
  goldenFiles: string[],
): RetrievalMetrics {
  const goldenIdSet = new Set(goldenChunkIds);
  const goldenFileSet = new Set(goldenFiles);

  const top5 = retrievedChunkIds.slice(0, 5);
  const top10 = retrievedChunkIds.slice(0, 10);
  const top5Files = retrievedFiles.slice(0, 5);

  const hits5 = top5.filter((id) => goldenIdSet.has(id)).length;
  const hits10 = top10.filter((id) => goldenIdSet.has(id)).length;

  // MRR: 1-indexed rank of the first golden chunk encountered
  let mrr = 0;
  for (let i = 0; i < retrievedChunkIds.length; i++) {
    if (goldenIdSet.has(retrievedChunkIds[i])) {
      mrr = 1 / (i + 1);
      break;
    }
  }

  // File-level fallback: useful when chunk IDs have drifted but file paths haven't
  const fileRecall5 = top5Files.some((f) => goldenFileSet.has(f)) ? 1 : 0;

  return {
    recall_at_5: hits5 > 0 ? 1 : 0,
    recall_at_10: hits10 > 0 ? 1 : 0,
    hit_at_5: goldenChunkIds.length > 0 ? hits5 / goldenChunkIds.length : 0,
    hit_at_10: goldenChunkIds.length > 0 ? hits10 / goldenChunkIds.length : 0,
    mrr,
    golden_count: goldenChunkIds.length,
    retrieved_golden_count_top10: hits10,
    file_recall_at_5: fileRecall5,
  };
}

export type AggregateMetrics = {
  count: number;
  recall_at_5_mean: number;
  recall_at_10_mean: number;
  hit_at_5_mean: number;
  hit_at_10_mean: number;
  mrr_mean: number;
  file_recall_at_5_mean: number;
};

export function aggregateRetrievalMetrics(perExample: RetrievalMetrics[]): AggregateMetrics {
  const n = perExample.length;
  if (n === 0) return { count: 0, recall_at_5_mean: 0, recall_at_10_mean: 0, hit_at_5_mean: 0, hit_at_10_mean: 0, mrr_mean: 0, file_recall_at_5_mean: 0 };
  const sum = (key: keyof RetrievalMetrics) => perExample.reduce((acc, m) => acc + (m[key] as number), 0);
  return {
    count: n,
    recall_at_5_mean: sum('recall_at_5') / n,
    recall_at_10_mean: sum('recall_at_10') / n,
    hit_at_5_mean: sum('hit_at_5') / n,
    hit_at_10_mean: sum('hit_at_10') / n,
    mrr_mean: sum('mrr') / n,
    file_recall_at_5_mean: sum('file_recall_at_5') / n,
  };
}
