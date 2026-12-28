#!/usr/bin/env node
import { Command, Option } from 'commander';
import { db, repositories, evalDatasets, evalExamples, eq } from '@cortex/db';
import {
  runRetrievalEval,
  deriveAnchors,
  percent,
  EVAL_KS,
  buildBatches,
  generateExamplesForBatch,
  runFullEval,
  parseMaxCostUsd,
  RETRIEVE_MODES,
} from '@cortex/evals';
import { exportRecordings } from './demo-export';
import pLimit from 'p-limit';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
  .command('dataset:anchors <datasetId>')
  .description('Derive golden anchors from golden chunk ids, while those chunks still exist')
  .action(async (datasetId) => {
    const { derived, skipped } = await deriveAnchors(datasetId);
    console.log(`Derived anchors for ${derived} examples`);
    if (skipped.length) console.log(`Skipped, a golden chunk is gone or its text is not unique: ${skipped.join(', ')}`);
    process.exit(0);
  });

program
  .command('eval:retrieval <datasetId>')
  .addOption(new Option('--mode <m>', 'retrieval mode; fts is the baseline').choices(RETRIEVE_MODES).default('full'))
  .option('-k, --top-k <n>', 'final results to evaluate', '10')
  .option('--name <name>', 'name of the stored run')
  .action(async (datasetId, o) => {
    const { runId, summary, unscored, unresolved_anchors, results } = await runRetrievalEval(datasetId, {
      mode: o.mode, topK: Number(o.topK),
    }, { name: o.name });
    console.log(`\nMode: ${o.mode} · k=${o.topK}`);
    console.log(`Scored: ${summary.count}/${results.length} · Unscored: ${unscored} · Unresolved anchors: ${unresolved_anchors}`);
    console.log('k    hit rate  recall    precision  nDCG');
    for (const k of EVAL_KS) {
      const row = [summary.hit_rate_at_k, summary.recall_at_k, summary.precision_at_k].map((m) => percent(m[k]).padEnd(10));
      console.log(`${String(k).padEnd(5)}${row.join('')}${summary.ndcg_at_k[k]?.toFixed(3) ?? '-'}`);
    }
    console.log(`MRR:    ${summary.mrr?.toFixed(3) ?? '-'}`);
    console.log(`File@5: ${percent(summary.file_recall_at_5 ?? undefined)}`);
    const misses = results.filter((r) => r.metrics.hit_rate_at_k?.[5] === 0);
    if (misses.length) {
      console.log(`\n${misses.length} missed at k=5. First 5:`);
      for (const m of misses.slice(0, 5)) console.log(`  - ${m.question.slice(0, 80)}`);
    }
    for (const r of results) {
      for (const { path, quote, reason } of r.metrics.unresolved_anchors) {
        console.log(`Unresolved anchor (${reason}) in "${r.question.slice(0, 60)}": ${path} ${JSON.stringify(quote.slice(0, 80))}`);
      }
      if (r.metrics.missing_chunk_ids.length > 0) {
        console.log(`Unscored "${r.question.slice(0, 60)}": golden chunks no longer indexed: ${r.metrics.missing_chunk_ids.join(', ')}`);
      }
    }
    console.log(`\nRun ID: ${runId}`);
    process.exit(0);
  });

program
  .command('eval:run <datasetId> <name>')
  .addOption(new Option('--mode <m>', 'retrieval mode').choices(RETRIEVE_MODES).default('full'))
  .option('-k, --top-k <n>', 'final results', '10')
  .option('--rerank-k <n>', 'rerank top-k', '5')
  .option('--no-judge', 'skip LLM judge (faster, cheaper)')
  .option('--max-cost-usd <n>', 'stop a question before its agent requests could cost more; needs --no-judge')
  .option('--resume <runId>', 'continue an existing run, skipping examples it already has results for')
  .action(async (datasetId, name, o) => {
    let maxCostUsd: number | undefined;
    try {
      if (o.maxCostUsd !== undefined) maxCostUsd = parseMaxCostUsd(o.maxCostUsd, o.judge !== false);
    } catch (err) {
      program.error((err as Error).message);
    }
    const config = {
      name,
      maxCostUsd,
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

program
  .command('demo:export <runId> <exampleIds...>')
  .description('Write recorded answers for the public pages. The first question is the home page')
  .option('--note <exampleId=sentence>', 'why Cortex struggled with that question (repeatable)', (value: string, all: string[]) => [...all, value], [] as string[])
  .option('--out <dir>', 'where to write', resolve(__dirname, '../../web/src/demo'))
  .action(async (runId, exampleIds: string[], o: { note: string[]; out: string }) => {
    try {
      // Only the host: the URL holds a password.
      console.log(`Reading the database at ${databaseHost()}`);
      const notes = Object.fromEntries(o.note.map((note) => {
        const at = note.indexOf('=');
        if (at < 1) throw new Error('--note takes <exampleId>=<sentence>');
        return [note.slice(0, at), note.slice(at + 1)];
      }));
      const written = await exportRecordings(runId, exampleIds, { outDir: o.out, notes });
      for (const { path, recording } of written) console.log(`Wrote ${path} (${recording.model}, $${recording.costUsd.toFixed(4)})`);
      if (written.length < 3 || written.length > 5) console.warn('The home page is meant to have 3 to 5 questions.');
      if (!written.some((w) => w.recording.struggled)) console.warn('No question has a --note saying where Cortex struggled.');
      process.exit(0);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

function databaseHost(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').host;
  } catch {
    // The parser's own error would repeat the value.
    throw new Error('DATABASE_URL is not set to a database URL');
  }
}

// Keep program.parseAsync() as the LAST statement of this file.
program.parseAsync();
