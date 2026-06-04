import { db, evalDatasets, evalExamples, evalRuns, evalResults, eq } from '@cortex/db';
import { runAgent, searchCodebase, readFile, listDirectory, extractRetrievedChunkIds } from '@cortex/agent';
import { judgeAnswer, aggregateJudgeScores } from './judge';
import { computeRetrievalMetrics, aggregateRetrievalMetrics } from './metrics';
import pLimit from 'p-limit';
import { execSync } from 'node:child_process';

// Pricing constants — claude-sonnet-4-6
const COST_PER_INPUT_MTOK = 3.0;
const COST_PER_CACHED_INPUT_MTOK = 0.30;
const COST_PER_OUTPUT_MTOK = 15.0;

function computeCost(tokensIn: number, cacheRead: number, tokensOut: number): number {
  // Anthropic usage.input_tokens already EXCLUDES cache-read tokens — they are
  // billed separately at the cached rate. Do NOT subtract cacheRead again.
  const uncachedIn = tokensIn;
  return (
    (uncachedIn / 1_000_000) * COST_PER_INPUT_MTOK +
    (cacheRead / 1_000_000) * COST_PER_CACHED_INPUT_MTOK +
    (tokensOut / 1_000_000) * COST_PER_OUTPUT_MTOK
  );
}

export type RunConfig = {
  name: string;
  retrievalMode: 'vector' | 'fts' | 'hybrid' | 'full';
  topK: number;
  rerankTopK?: number;
  rrfK?: number;
  agentModel: string;
  maxIterations: number;
  maxInputTokens?: number;
  judgeEnabled: boolean;
};

export async function runFullEval(datasetId: string, config: RunConfig, concurrency = 3, resumeRunId?: string) {
  const [dataset] = await db.select().from(evalDatasets).where(eq(evalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new Error('Dataset not found');

  const examples = await db.select().from(evalExamples).where(eq(evalExamples.datasetId, datasetId));

  // Resume: reopen an existing run and skip examples it already has results for.
  // Fresh: stamp gitSha + insert a new run row.
  let run: typeof evalRuns.$inferSelect;
  let doneIds = new Set<string>();
  if (resumeRunId) {
    const [existing] = await db.select().from(evalRuns).where(eq(evalRuns.id, resumeRunId)).limit(1);
    if (!existing) throw new Error(`Run not found: ${resumeRunId}`);
    run = existing;
    const done = await db.select({ exampleId: evalResults.exampleId }).from(evalResults).where(eq(evalResults.runId, run.id));
    doneIds = new Set(done.map((d) => d.exampleId));
    console.log(`Resuming run ${run.id} (${run.name}): ${doneIds.size} done, ${examples.length - doneIds.size} remaining`);
  } else {
    let gitSha = '';
    try { gitSha = execSync('git rev-parse HEAD').toString().trim(); } catch {}
    [run] = await db.insert(evalRuns).values({
      datasetId, name: config.name, config, gitSha, exampleCount: examples.length,
    }).returning();
    console.log(`Run ${run.id} (${config.name}) starting on ${examples.length} examples...`);
  }

  const todo = examples.filter((ex) => !doneIds.has(ex.id));
  const limit = pLimit(concurrency);
  let failed = 0;

  await Promise.all(todo.map((ex, i) => limit(async () => {
   try {
    const start = Date.now();
    const retrievalLatency = 0;

    // We run the full agent (which internally retrieves), then evaluate
    // retrieval after-the-fact from the trace. Minimal, deterministic tool set:
    // omit searchGithubIssues (needs githubAccessToken) and web search (non-reproducible).
    const agentResult = await runAgent({
      question: ex.question,
      tools: [searchCodebase, readFile, listDirectory],
      ctx: { repositoryId: dataset.repositoryId, userId: 'eval' },
      opts: { model: config.agentModel, maxIterations: config.maxIterations, totalTimeoutMs: 360_000, maxInputTokens: config.maxInputTokens ?? 400_000 },
    });
    const latencyMs = Date.now() - start;

    // Extract retrieved chunks from the trace (search_codebase calls)
    const retrievedChunkIds = extractRetrievedChunkIds(agentResult.trace);
    const retrievedSnippets = extractRetrievedSnippets(agentResult.trace, 5);
    const retrievedFiles = retrievedSnippets.map((s) => s.filePath);

    const retrievalMetrics = computeRetrievalMetrics(
      retrievedChunkIds,
      retrievedFiles,
      ex.goldenChunkIds ?? [],
      ex.goldenFiles ?? [],
    );

    let judgeScores: Awaited<ReturnType<typeof judgeAnswer>> | null = null;
    if (config.judgeEnabled) {
      try {
        judgeScores = await judgeAnswer({
          question: ex.question,
          referenceAnswer: ex.referenceAnswer,
          goldenFiles: ex.goldenFiles ?? [],
          retrievedSnippets,
          answer: agentResult.answer,
        });
      } catch (err) {
        console.warn(`Judge failed for ${ex.id}: ${err}`);
      }
    }

    const costUsd = computeCost(
      agentResult.usage.totalInputTokens,
      agentResult.usage.cacheReadTokens,
      agentResult.usage.totalOutputTokens,
    );

    await db.insert(evalResults).values({
      runId: run.id,
      exampleId: ex.id,
      retrievedChunkIds,
      retrievalMetrics,
      answer: agentResult.answer,
      trace: agentResult.trace,
      judgeScores,
      latencyMs,
      retrievalLatencyMs: retrievalLatency,
      tokensIn: agentResult.usage.totalInputTokens,
      tokensOut: agentResult.usage.totalOutputTokens,
      cacheReadTokens: agentResult.usage.cacheReadTokens,
      costUsd,
    });

    console.log(`  [${i + 1}/${todo.length}] ${ex.question.slice(0, 60)}... · ${latencyMs}ms · $${costUsd.toFixed(4)}`);
   } catch (err) {
    // One example failing (rate limit, credit exhaustion, transient API error) must
    // not abort the whole batch and lose the run summary. Record + continue.
    failed++;
    console.warn(`  [${i + 1}/${todo.length}] FAILED ${ex.id}: ${err instanceof Error ? err.message : String(err)}`);
   }
  })));

  if (failed > 0) console.warn(`\n${failed}/${todo.length} examples failed and were skipped.`);

  // Aggregate over ALL persisted results for this run (resume-safe: combines prior + new).
  const persisted = await db.select({
    retrievalMetrics: evalResults.retrievalMetrics,
    judgeScores: evalResults.judgeScores,
    latencyMs: evalResults.latencyMs,
    costUsd: evalResults.costUsd,
  }).from(evalResults).where(eq(evalResults.runId, run.id));
  if (persisted.length === 0) throw new Error('No results to summarize (all examples failed).');

  const retrievalAgg = aggregateRetrievalMetrics(
    persisted.map((r) => r.retrievalMetrics as ReturnType<typeof computeRetrievalMetrics>),
  );
  const judgeAgg = aggregateJudgeScores(
    persisted.map((r) => r.judgeScores).filter((j): j is NonNullable<typeof j> => Boolean(j)) as Awaited<ReturnType<typeof judgeAnswer>>[],
  );

  const summary = {
    retrieval: retrievalAgg,
    judge: judgeAgg,
    latency_p50_ms: percentile(persisted.map((l) => l.latencyMs ?? 0), 0.5),
    latency_p95_ms: percentile(persisted.map((l) => l.latencyMs ?? 0), 0.95),
    cost_per_query_usd: persisted.reduce((s, l) => s + (l.costUsd ?? 0), 0) / persisted.length,
    total_cost_usd: persisted.reduce((s, l) => s + (l.costUsd ?? 0), 0),
    completed: persisted.length,
    failed,
  };

  await db.update(evalRuns).set({ finishedAt: new Date(), summary }).where(eq(evalRuns.id, run.id));

  console.log(`\n=== Run ${run.id} complete ===`);
  console.log(`Recall@5: ${(retrievalAgg.recall_at_5_mean * 100).toFixed(1)}%`);
  console.log(`MRR: ${retrievalAgg.mrr_mean.toFixed(3)}`);
  console.log(`Faithfulness: ${judgeAgg.faithfulness_mean.toFixed(2)}`);
  console.log(`Relevance: ${judgeAgg.relevance_mean.toFixed(2)}`);
  console.log(`Citation accuracy: ${judgeAgg.citation_accuracy_mean.toFixed(2)}`);
  console.log(`Latency p50: ${summary.latency_p50_ms}ms · p95: ${summary.latency_p95_ms}ms`);
  console.log(`Cost/query: $${summary.cost_per_query_usd.toFixed(4)} · Total: $${summary.total_cost_usd.toFixed(2)}`);

  return run.id;
}

function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.floor(sorted.length * p);
  return sorted[Math.min(idx, sorted.length - 1)];
}

// extractRetrievedChunkIds is imported from @cortex/agent; this is the snippet
// equivalent (file paths + content) which the agent package does not export.
function extractRetrievedSnippets(
  trace: unknown[],
  limit: number,
): { filePath: string; content: string }[] {
  const snippets: { filePath: string; content: string }[] = [];
  for (const ev of trace as Array<{ type?: string; toolName?: string; isError?: boolean; output?: { results?: { file_path: string; content: string }[] } }>) {
    if (ev.type === 'tool_result' && ev.toolName === 'search_codebase' && !ev.isError) {
      for (const r of ev.output?.results ?? []) {
        if (snippets.length >= limit) break;
        snippets.push({ filePath: r.file_path, content: r.content });
      }
    }
  }
  return snippets;
}
