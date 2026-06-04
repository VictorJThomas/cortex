#!/usr/bin/env node
import { Command } from 'commander';
import { db, repositories, evalDatasets, evalExamples, eq } from '@cortex/db';
import {
  runRetrievalEval,
  aggregateRetrievalMetrics,
  buildBatches,
  generateExamplesForBatch,
  runFullEval,
} from '@cortex/evals';
import pLimit from 'p-limit';
import { readFileSync } from 'node:fs';

const program = new Command();

program
  .command('dataset:create <repoName> <datasetName>')
  .option('-d, --description <desc>', 'description', '')
  .action(async (repoName, datasetName, opts) => {
    const [repo] = await db.select().from(repositories)
      .where(eq(repositories.githubFullName, repoName)).limit(1);
    if (!repo) { console.error(`Repo not found: ${repoName}`); process.exit(1); }
    const [ds] = await db.insert(evalDatasets).values({
      repositoryId: repo.id, name: datasetName, description: opts.description,
    }).returning();
    console.log(`Created dataset ${ds.id} (${ds.name}) for repo ${repo.id}`);
    process.exit(0);
  });

program
  .command('example:add <datasetId>')
  .requiredOption('-q, --question <q>')
  .option('-a, --answer <a>', 'reference answer')
  .option('-c, --chunks <ids>', 'comma-separated golden chunk IDs')
  .option('-f, --files <paths>', 'comma-separated golden file paths')
  .option('-t, --tags <tags>', 'comma-separated tags')
  .option('--difficulty <d>', 'easy | medium | hard', 'medium')
  .action(async (datasetId, o) => {
    const [ex] = await db.insert(evalExamples).values({
      datasetId,
      question: o.question,
      referenceAnswer: o.answer ?? null,
      goldenChunkIds: o.chunks?.split(',').filter(Boolean) ?? [],
      goldenFiles: o.files?.split(',').filter(Boolean) ?? [],
      tags: o.tags?.split(',').filter(Boolean) ?? [],
      difficulty: o.difficulty,
    }).returning();
    console.log(`Added example ${ex.id}`);
    process.exit(0);
  });

program
  .command('example:import <datasetId> <jsonlPath>')
  .description('Bulk import examples from a JSONL file')
  .action(async (datasetId, jsonlPath) => {
    const lines = readFileSync(jsonlPath, 'utf-8').split('\n').filter(Boolean);
    const rows = lines.map((l) => {
      const e = JSON.parse(l);
      return {
        datasetId,
        question: e.question,
        referenceAnswer: e.reference_answer ?? null,
        goldenChunkIds: e.golden_chunk_ids ?? [],
        goldenFiles: e.golden_files ?? [],
        tags: e.tags ?? [],
        difficulty: e.difficulty ?? 'medium',
      };
    });
    await db.insert(evalExamples).values(rows);
    console.log(`Imported ${rows.length} examples`);
    process.exit(0);
  });

program
  .command('dataset:generate <datasetId> <repositoryId>')
  .option('-n, --target <n>', 'target total examples', '50')
  .option('--batch-size <n>', 'chunks per batch', '6')
  .option('--per-batch <n>', 'examples per batch', '3')
  .action(async (datasetId, repositoryId, o) => {
    const target = Number(o.target);
    const batchSize = Number(o.batchSize);
    const perBatch = Number(o.perBatch);
    const maxBatches = Math.ceil((target / perBatch) * 1.5); // 50% over-provision; expect some drops

    const batches = await buildBatches(repositoryId, batchSize, maxBatches);
    console.log(`Generating ~${target} examples from ${batches.length} batches...`);

    const limit = pLimit(3);
    let inserted = 0;

    await Promise.all(batches.map((batch) => limit(async () => {
      if (inserted >= target) return;
      const examples = await generateExamplesForBatch(batch, perBatch);
      if (examples.length === 0) return;

      const rows = examples.map((e) => ({
        datasetId,
        question: e.question,
        referenceAnswer: e.reference_answer,
        goldenChunkIds: e.golden_chunk_ids,
        goldenFiles: e.golden_files,
        tags: e.tags,
        difficulty: e.difficulty,
      }));
      await db.insert(evalExamples).values(rows);
      inserted += rows.length;
      console.log(`  +${rows.length} (total: ${inserted}/${target})`);
    })));

    console.log(`\nDone. Inserted ${inserted} examples.`);
    process.exit(0);
  });

program
  .command('eval:retrieval <datasetId>')
  .option('--mode <m>', 'vector | fts | hybrid | full', 'full')
  .option('-k, --top-k <n>', 'final results to evaluate', '10')
  .action(async (datasetId, o) => {
    const results = await runRetrievalEval(datasetId, {
      mode: o.mode, topK: Number(o.topK),
    });
    const agg = aggregateRetrievalMetrics(results.map((r) => r.metrics));
    console.log(`\nMode: ${o.mode} · k=${o.topK}`);
    console.log(`Recall@5:   ${(agg.recall_at_5_mean * 100).toFixed(1)}%`);
    console.log(`Recall@10:  ${(agg.recall_at_10_mean * 100).toFixed(1)}%`);
    console.log(`Hit@5:      ${(agg.hit_at_5_mean * 100).toFixed(1)}%`);
    console.log(`MRR:        ${agg.mrr_mean.toFixed(3)}`);
    console.log(`File@5:     ${(agg.file_recall_at_5_mean * 100).toFixed(1)}%`);
    const misses = results.filter((r) => r.metrics.recall_at_5 === 0);
    if (misses.length) {
      console.log(`\n${misses.length} missed at k=5. First 5:`);
      for (const m of misses.slice(0, 5)) console.log(`  - ${m.question.slice(0, 80)}`);
    }
    process.exit(0);
  });

program
  .command('eval:run <datasetId> <name>')
  .option('--mode <m>', 'retrieval mode', 'full')
  .option('-k, --top-k <n>', 'final results', '10')
  .option('--rerank-k <n>', 'rerank top-k', '5')
  .option('--no-judge', 'skip LLM judge (faster, cheaper)')
  .option('--resume <runId>', 'continue an existing run, skipping examples it already has results for')
  .action(async (datasetId, name, o) => {
    const config = {
      name,
      retrievalMode: o.mode,
      topK: Number(o.topK),
      rerankTopK: Number(o.rerankK),
      agentModel: 'claude-sonnet-4-6',
      maxIterations: 25,
      maxInputTokens: 400_000,
      judgeEnabled: o.judge !== false,
    };
    const runId = await runFullEval(datasetId, config, 3, o.resume);
    console.log(`\nRun ID: ${runId}`);
    process.exit(0);
  });

// Keep program.parseAsync() as the LAST statement of this file.
program.parseAsync();
