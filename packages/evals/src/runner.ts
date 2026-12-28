import { db, evalDatasets, evalExamples, evalRuns, evalResults, eq } from '@cortex/db';
import { runAgent, searchCodebase, readFile, listDirectory, extractRetrievedChunkIds, emptyUsage } from '@cortex/agent';
import { judgeAnswer, aggregateJudgeScores } from './judge';
import { resolveGold } from './anchors';
import { evalScope, modelsUsed, patientRetrieval } from './scope';
import { computeRetrievalMetrics, aggregateRetrievalMetrics, countUnscored } from './metrics';
import { computeCost } from '@cortex/shared/pricing';
import pLimit from 'p-limit';
import { execSync } from 'node:child_process';

export type RunConfig = {
  name: string;
  retrievalMode: 'bm25' | 'vector' | 'fts' | 'hybrid' | 'full';
  topK: number;
  rerankTopK?: number;
  rrfK?: number;
  agentModel: string;
  maxIterations: number;
  maxInputTokens?: number;
  /** USD per example, for the agent only: the judge and Voyage are not in it. */
  maxCostUsd?: number;
  judgeEnabled: boolean;
};

/** The value of `eval:run --max-cost-usd`. */
export function parseMaxCostUsd(value: string, judge: boolean): number {
  const usd = Number(value);
  if (!Number.isFinite(usd) || usd <= 0) throw new Error('--max-cost-usd takes a positive number of US dollars');
  if (judge) throw new Error('--max-cost-usd does not cover the judge: add --no-judge');
  return usd;
}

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
    // One summary must not mix kinds of run or ways of scoring.
    const kind = (existing.config as { kind?: string }).kind;
    if (kind !== 'agent') {
      const why = kind === 'retrieval' ? 'it is a retrieval run' : 'it was stored with the older scoring';
      throw new Error(`Run ${resumeRunId} cannot be resumed: ${why}. Start a new run.`);
    }
    const stored = existing.config as { embedModel?: string; rerankModel?: string };
    const current = modelsUsed('full');
    if (stored.embedModel !== current.embedModel || stored.rerankModel !== current.rerankModel) {
      const used = `${stored.embedModel ?? 'not recorded'} and ${stored.rerankModel ?? 'not recorded'}`;
      throw new Error(`Run ${resumeRunId} cannot be resumed: its models (${used}) are not the current ones `
        + `(${current.embedModel} and ${current.rerankModel}). Start a new run.`);
    }
    run = existing;
    const done = await db.select({ exampleId: evalResults.exampleId }).from(evalResults).where(eq(evalResults.runId, run.id));
    doneIds = new Set(done.map((d) => d.exampleId));
    console.log(`Resuming run ${run.id} (${run.name}): ${doneIds.size} done, ${examples.length - doneIds.size} remaining`);
  } else {
    let gitSha = '';
    try { gitSha = execSync('git rev-parse HEAD').toString().trim(); } catch {}
    [run] = await db.insert(evalRuns).values({
      datasetId, name: config.name, gitSha, exampleCount: examples.length,
      // The agent's search tool always runs the full mode.
      config: { ...config, ...modelsUsed('full'), kind: 'agent' },
    }).returning();
    console.log(`Run ${run.id} (${config.name}) starting on ${examples.length} examples...`);
  }

  const scope = await evalScope(dataset.repositoryId);
  const retrieval = patientRetrieval();
  const todo = examples.filter((ex) => !doneIds.has(ex.id));
  const limit = pLimit(concurrency);
  let failed = 0;

  await Promise.all(todo.map((ex, i) => limit(async () => {
   // Kept outside the try: an example that throws has still been billed.
   const usage = emptyUsage();
   const spend = { unknownUsd: 0 };
   const usedUsd = () => spend.unknownUsd + computeCost(
     usage.totalInputTokens, usage.cacheReadTokens, usage.totalOutputTokens, 'claude-sonnet-4-6', usage.cacheWriteTokens,
   );
   try {
    // Before the paid call: an example whose gold cannot be read must not cost anything.
    const gold = await resolveGold(dataset.repositoryId, ex);
    for (const { path, quote, reason } of gold.unresolved) console.warn(`  Unresolved anchor (${reason}) ${path}: ${JSON.stringify(quote)}`);
    if (gold.missingChunkIds.length > 0) console.warn(`  Unscored ${ex.id}: golden chunks no longer indexed: ${gold.missingChunkIds.join(', ')}`);

    const start = Date.now();
    const retrievalLatency = 0;

    // We run the full agent (which internally retrieves), then evaluate
    // retrieval after-the-fact from the trace. Minimal, deterministic tool set:
    // omit searchGithubIssues (needs githubAccessToken) and web search (non-reproducible).
    const agentResult = await runAgent({
      question: ex.question,
      tools: [searchCodebase, readFile, listDirectory],
      ctx: { scope, retrieval, repositoryId: dataset.repositoryId, userId: 'eval' },
      opts: {
        model: config.agentModel, maxIterations: config.maxIterations, totalTimeoutMs: 360_000,
        maxInputTokens: config.maxInputTokens ?? 400_000, maxCostUsd: config.maxCostUsd,
      },
      usage,
      spend,
    });
    const latencyMs = Date.now() - start;
    // An answer built on a fallback or a failed search would be summarised as a normal one.
    // Nothing is stored, so --resume tries the example again.
    const degraded = searchProblems(agentResult.trace);
    if (degraded.length > 0) throw new Error(`Retrieval degraded, example not recorded: ${degraded.join('; ')}`);

    // Extract retrieved chunks from the trace (search_codebase calls)
    const retrievedChunkIds = extractRetrievedChunkIds(agentResult.trace);
    const retrievedSnippets = extractRetrievedSnippets(agentResult.trace, 5);
    const retrievedFiles = retrievedSnippets.map((s) => s.filePath);

    const retrievalMetrics = computeRetrievalMetrics(retrievedChunkIds, retrievedFiles, gold);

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
      'claude-sonnet-4-6',
      agentResult.usage.cacheWriteTokens,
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

    console.log(`  [${i + 1}/${todo.length}] ${ex.question.slice(0, 60)}... · ${latencyMs}ms · $${costUsd.toFixed(4)}`
      + (spend.unknownUsd > 0 ? ` (plus up to $${spend.unknownUsd.toFixed(4)} for failed requests)` : ''));
   } catch (err) {
    // One example failing (rate limit, credit exhaustion, transient API error) must
    // not abort the whole batch and lose the run summary. Record + continue.
    failed++;
    console.warn(`  [${i + 1}/${todo.length}] FAILED ${ex.id}: ${err instanceof Error ? err.message : String(err)}`);
    if (config.maxCostUsd !== undefined) console.warn(`  Not stored; it had used about $${usedUsd().toFixed(4)}.`);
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

  const retrievalAgg = aggregateRetrievalMetrics(persisted.map((r) => r.retrievalMetrics));
  const counts = countUnscored(persisted.map((r) => r.retrievalMetrics));
  const judgeAgg = aggregateJudgeScores(
    persisted.map((r) => r.judgeScores).filter((j): j is NonNullable<typeof j> => Boolean(j)) as Awaited<ReturnType<typeof judgeAnswer>>[],
  );

  const summary = {
    retrieval: retrievalAgg,
    ...counts,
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
  console.log(`Scored: ${retrievalAgg.count}/${persisted.length} · Unscored: ${counts.unscored} · Unresolved anchors: ${counts.unresolved_anchors}`);
  console.log(`Hit rate@5: ${percent(retrievalAgg.hit_rate_at_k[5])} · Recall@5: ${percent(retrievalAgg.recall_at_k[5])}`);
  console.log(`MRR: ${retrievalAgg.mrr?.toFixed(3) ?? '-'}`);
  console.log(`Faithfulness: ${judgeAgg.faithfulness_mean.toFixed(2)}`);
  console.log(`Relevance: ${judgeAgg.relevance_mean.toFixed(2)}`);
  console.log(`Citation accuracy: ${judgeAgg.citation_accuracy_mean.toFixed(2)}`);
  console.log(`Latency p50: ${summary.latency_p50_ms}ms · p95: ${summary.latency_p95_ms}ms`);
  console.log(`Cost/query: $${summary.cost_per_query_usd.toFixed(4)} · Total: $${summary.total_cost_usd.toFixed(2)}`);

  return run.id;
}

export function percent(value: number | undefined): string {
  return value === undefined ? '-' : `${(value * 100).toFixed(1)}%`;
}

function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.floor(sorted.length * p);
  return sorted[Math.min(idx, sorted.length - 1)];
}

/** Why any search of a trace was not a full one. */
function searchProblems(trace: unknown[]): string[] {
  const reasons = new Set<string>();
  for (const ev of trace as Array<{ type?: string; toolName?: string; isError?: boolean; output?: unknown }>) {
    if (ev.type !== 'tool_result' || ev.toolName !== 'search_codebase') continue;
    if (ev.isError) reasons.add(String(ev.output));
    else for (const reason of (ev.output as { degraded?: string[] }).degraded ?? []) reasons.add(reason);
  }
  return [...reasons];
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
