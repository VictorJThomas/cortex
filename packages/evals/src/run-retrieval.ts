import { db, evalDatasets, evalExamples, evalRuns, evalResults, eq } from '@cortex/db';
import { retrieve, type RetrieveMode, type RetrieveOptions } from '@cortex/embeddings';
import pLimit from 'p-limit';
import { execSync } from 'node:child_process';
import { resolveGold } from './anchors';
import { evalScope, modelsUsed, patientRetrieval } from './scope';
import { aggregateRetrievalMetrics, computeRetrievalMetrics, countUnscored, type RankedResult, type RetrievalMetrics } from './metrics';

export type RetrievalConfig = {
  mode: RetrieveMode;
  topK: number;          // final number of results to evaluate
  candidatePool?: number; // per-channel candidates before fusion/rerank, default 40
  rrfK?: number;          // RRF constant, default 60
};

export type RetrievalExampleResult = {
  exampleId: string;
  question: string;
  retrievedChunkIds: string[];
  retrievedFiles: string[];
  ranking: RankedResult[];
  metrics: RetrievalMetrics;
  latencyMs: number;
};

function toRetrieveOptions(cfg: RetrievalConfig): RetrieveOptions {
  return {
    mode: cfg.mode,
    topK: cfg.topK,
    candidates: cfg.candidatePool,
    rrfK: cfg.rrfK,
    ...patientRetrieval(),
  };
}

/** Runs retrieval for every example and stores the run, with its ranking per question. */
export async function runRetrievalEval(
  datasetId: string,
  config: RetrievalConfig,
  { name = `retrieval ${config.mode}`, concurrency = 5 } = {},
) {
  const [dataset] = await db.select().from(evalDatasets).where(eq(evalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new Error(`Dataset not found: ${datasetId}`);

  const examples = await db.select().from(evalExamples).where(eq(evalExamples.datasetId, datasetId));
  const limit = pLimit(concurrency);
  const opts = toRetrieveOptions(config);
  const scope = await evalScope(dataset.repositoryId);
  const startedAt = new Date();

  const results: RetrievalExampleResult[] = await Promise.all(examples.map((ex) => limit(async () => {
    const gold = await resolveGold(dataset.repositoryId, ex);
    const start = Date.now();
    const { evidence: retrieved, degraded } = await retrieve(scope, ex.question, opts);
    const latencyMs = Date.now() - start;
    // A fallback result stored under this configuration would be a wrong number.
    if (degraded.length > 0) throw new Error(`Retrieval degraded, no run recorded: ${degraded.join('; ')}`);

    return {
      exampleId: ex.id,
      question: ex.question,
      retrievedChunkIds: retrieved.map((r) => r.chunkId),
      retrievedFiles: retrieved.map((r) => r.path),
      ranking: retrieved.map((r) => ({
        path: r.path,
        startLine: r.startLine,
        endLine: r.endLine,
        relevant: gold.targets.some((ids) => ids.has(r.chunkId)),
      })),
      metrics: computeRetrievalMetrics(retrieved.map((r) => r.chunkId), retrieved.map((r) => r.path), gold),
      latencyMs,
    };
  })));

  const retrievalSummary = aggregateRetrievalMetrics(results.map((r) => r.metrics));
  const counts = countUnscored(results.map((r) => r.metrics));
  let gitSha = '';
  try { gitSha = execSync('git rev-parse HEAD').toString().trim(); } catch (err) {
    console.warn(`No git revision recorded: ${err instanceof Error ? err.message : String(err)}`);
  }

  const runId = await db.transaction(async (tx) => {
    const [run] = await tx.insert(evalRuns).values({
      datasetId,
      name,
      config: { ...config, ...modelsUsed(config.mode), name, kind: 'retrieval' },
      gitSha,
      startedAt,
      finishedAt: new Date(),
      exampleCount: examples.length,
      summary: { retrieval: retrievalSummary, ...counts, completed: results.length },
    }).returning();
    if (results.length > 0) {
      await tx.insert(evalResults).values(results.map((r) => ({
        runId: run.id,
        exampleId: r.exampleId,
        retrievedChunkIds: r.retrievedChunkIds,
        retrievalMetrics: r.metrics,
        trace: r.ranking,
        latencyMs: r.latencyMs,
        retrievalLatencyMs: r.latencyMs,
      })));
    }
    return run.id;
  });

  return { runId, summary: retrievalSummary, ...counts, results };
}
