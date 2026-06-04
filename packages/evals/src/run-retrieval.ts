import { db, evalDatasets, evalExamples, eq } from '@cortex/db';
import { retrieve, type RetrieveOptions } from '@cortex/embeddings';
import pLimit from 'p-limit';
import { computeRetrievalMetrics, type RetrievalMetrics } from './metrics';

export type RetrievalConfig = {
  mode: 'vector' | 'fts' | 'hybrid' | 'full';
  topK: number;          // final number of results to evaluate (maps to rerankTopK)
  candidatePool?: number; // per-strategy candidates before fusion/rerank (retrieve.topK), default 20
  rrfK?: number;          // RRF constant (retrieve.k), default 60
};

export type RetrievalExampleResult = {
  exampleId: string;
  question: string;
  retrievedChunkIds: string[];
  retrievedFiles: string[];
  metrics: RetrievalMetrics;
  latencyMs: number;
};

function toRetrieveOptions(cfg: RetrievalConfig): RetrieveOptions {
  return {
    mode: cfg.mode,
    rerank: cfg.mode === 'full',     // only 'full' reranks; others return raw top-K
    rerankTopK: cfg.topK,            // IMPORTANT: this is the final result count for ALL modes
    topK: cfg.candidatePool ?? 20,
    k: cfg.rrfK ?? 60,
  };
}

export async function runRetrievalEval(
  datasetId: string,
  config: RetrievalConfig,
  concurrency = 5,
): Promise<RetrievalExampleResult[]> {
  const [dataset] = await db.select().from(evalDatasets).where(eq(evalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new Error(`Dataset not found: ${datasetId}`);

  const examples = await db.select().from(evalExamples).where(eq(evalExamples.datasetId, datasetId));
  const limit = pLimit(concurrency);
  const opts = toRetrieveOptions(config);

  return Promise.all(examples.map((ex) => limit(async () => {
    const start = Date.now();
    const retrieved = await retrieve(dataset.repositoryId, ex.question, opts);
    const latencyMs = Date.now() - start;

    const metrics = computeRetrievalMetrics(
      retrieved.map((r) => r.id),
      retrieved.map((r) => r.filePath),
      ex.goldenChunkIds ?? [],
      ex.goldenFiles ?? [],
    );

    return {
      exampleId: ex.id,
      question: ex.question,
      retrievedChunkIds: retrieved.map((r) => r.id),
      retrievedFiles: retrieved.map((r) => r.filePath),
      metrics,
      latencyMs,
    };
  })));
}
