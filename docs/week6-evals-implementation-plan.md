# Week 6 — Eval Harness Implementation Plan

> **Audience:** an implementing agent. Follow steps in order. Where the Notion
> Week 6 spec disagrees with the actual codebase, **this plan wins** — the
> deviations are called out explicitly in §0 and inline. Do not copy the Notion
> code verbatim; several function signatures in it are wrong for this repo.

## Goal (end state)

- `eval_datasets`, `eval_examples`, `eval_runs`, `eval_results` tables.
- `packages/evals` — metrics, generator, retrieval runner, judge, full runner.
- `apps/eval` — CLI: `dataset:create`, `example:add`, `example:import`,
  `dataset:generate`, `eval:retrieval`, `eval:run`.
- `apps/api` `/evals` routes (runs list, run detail) behind auth.
- `apps/web` `/dashboard/evals` (runs list) + `/dashboard/evals/[id]` (run detail).
- `docs/findings.md` (author fills numbers after running experiments — manual).

---

## 0. Codebase reality vs. Notion spec — READ FIRST

These are verified against the current tree. The Notion snippets are wrong here:

1. **Retrieval API (`@cortex/embeddings`) has different signatures.** Actual
   (`packages/embeddings/src/retrieval.ts`):
   ```ts
   vectorSearch(repositoryId: string, embedding: number[], topK?): Promise<RetrievedChunk[]>
   ftsSearch(repositoryId: string, query: string, topK?): Promise<RetrievedChunk[]>
   hybridSearch(vectorResults: RetrievedChunk[], ftsResults: RetrievedChunk[], k?): RetrievedChunk[]  // pure RRF fusion, NOT async, NOT a DB call
   retrieve(repositoryId: string, query: string, options?: RetrieveOptions): Promise<RetrievedChunk[]>
   ```
   `RetrieveOptions = { mode?: 'vector'|'fts'|'hybrid'|'full'; rerank?: boolean; rerankTopK?: number; topK?: number; k?: number }`.
   `RetrievedChunk = { id, repositoryId, filePath, symbolName, symbolKind, startLine, endLine, content, tokenCount, score }`.
   - The Notion `run-retrieval.ts` passes `(voyage, repoId, question, ...)` and calls
     `hybridSearch(voyage, ...)` — **all wrong**. Use `retrieve()` for every mode
     instead (it already implements vector/fts/hybrid/full + rerank internally and
     constructs its own `VoyageClient` from `process.env.VOYAGE_API_KEY`). See §4.
   - `retrieve()` for non-full/non-rerank modes returns `candidates.slice(0, rerankTopK)`.
     So **`rerankTopK` is the final result count** for ALL modes. To eval top-10 you
     must pass `rerankTopK: 10`.

2. **Auth type.** `apps/api/src/middleware/auth.ts` exports `requireAuth` and type
   `AuthVariables` (not `AuthContext`). Routes must be `new Hono<AuthVariables>()`
   and read `c.get('user')`.

3. **Web API base URL.** Use `import { API_URL } from '@/lib/api'` (client) — the repo
   normalizes `NEXT_PUBLIC_API_URL` there. Don't hardcode `process.env.NEXT_PUBLIC_API_URL`.

4. **`extractRetrievedChunkIds` already exists** in `packages/agent/src/index.ts` and is
   exported. Do NOT re-implement it. `extractRetrievedSnippets` does NOT exist — define it
   locally in the runner (§6).

5. **`search_codebase` tool result shape** (`packages/agent/src/tools/search-codebase.ts`):
   `{ results: [{ id, file_path, start_line, end_line, symbol, symbol_kind, score, content }] }`.
   Snippet extraction must read `r.file_path` and `r.content`. Matches Notion's helper. Good.

6. **`runAgent` signature** (`packages/agent/src/loop.ts`):
   ```ts
   runAgent({ question, tools, serverTools?, ctx, opts?, priorMessages? }): Promise<AgentResult>
   ```
   `ctx: ToolContext = { repositoryId, userId, githubAccessToken? }`.
   `AgentResult = { answer, trace, usage: { totalInputTokens, totalOutputTokens, cacheReadTokens, cacheWriteTokens, iterations } }`.
   Use `usage.totalInputTokens / .cacheReadTokens / .totalOutputTokens` for cost (matches Notion).

7. **CLI env loading.** Root `package.json` runs the existing CLI as
   `dotenv -e .env.local -- tsx apps/cli/src/index.ts`. The new eval script **must**
   load env the same way or `DATABASE_URL`/`ANTHROPIC_API_KEY`/`VOYAGE_API_KEY` will be
   undefined. Use the `cortex:eval` script in §3.4 (with `dotenv -e .env.local`).

8. **Packages are consumed as raw TS** (`main: ./src/*.ts`, run via `tsx`). No build step
   needed for workspace consumers. Match `packages/db/package.json` style for the new
   `packages/evals/package.json`.

9. **`chunks.fts_vector`** is a generated tsvector column created by raw SQL migration
   (used in `ftsSearch`), not declared in `schema.ts`. Don't touch it.

---

## 1. MANUAL SETUP (author does these — agent must NOT)

The agent should pause and surface these; the author runs them.

- [ ] **Secrets** in `.env.local` at repo root: `DATABASE_URL`, `ANTHROPIC_API_KEY`,
      `VOYAGE_API_KEY`. (Already present from prior weeks — just confirm.)
- [ ] **Repos indexed**: Hono (`honojs/hono`), FastAPI, Reachly must exist in
      `repositories` with `status='ready'` and embedded chunks. Get their repo IDs:
      ```sql
      SELECT id, github_full_name, status, chunk_count FROM repositories;
      ```
- [ ] **Install deps** after the agent edits `package.json` files:
      `pnpm install`
- [ ] **Generate + apply migration** after the agent edits `schema.ts`:
      ```bash
      pnpm --filter @cortex/db db:generate
      pnpm --filter @cortex/db db:migrate
      ```
      (Review the generated SQL in `packages/db/drizzle/` before applying.)
- [ ] **Hand-seed 5 examples/repo** (Day 1) using the playground to find golden chunk IDs.
- [ ] **Bulk generate + curate** (Day 2): run `dataset:generate`, then the manual
      review/`DELETE` pass in Postgres. ~15-20% of generated rows are junk — delete them.
- [ ] **Run experiments** (Day 5): the 5 `eval:run` configs per repo. Save run IDs.
- [ ] **Validate judge** (Day 4): eyeball 10 judgments, sharpen rubric if disagreement >2/10.
- [ ] **Write `docs/findings.md`** numbers from real runs (template in §8).
- [ ] Optional: add an `/dashboard/evals` nav link wherever the dashboard nav lives.

---

## 2. Day 1 (morning) — Schema

**File:** `packages/db/src/schema.ts`

2.1 Extend the top import to add `doublePrecision` (everything else already imported):
```ts
import { pgTable, uuid, text, timestamp, integer, primaryKey, index, uniqueIndex, customType, jsonb, doublePrecision } from 'drizzle-orm/pg-core';
```

2.2 Append these four tables at the end of the file (after `messages`). `repositories`,
`evalDatasets`, `evalExamples`, `evalRuns` are referenced in FKs — keep this order:

```ts
export const evalDatasets = pgTable('eval_datasets', {
  id: uuid('id').defaultRandom().primaryKey(),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({ repoIdx: index('eval_datasets_repo_idx').on(t.repositoryId) }));

export const evalExamples = pgTable('eval_examples', {
  id: uuid('id').defaultRandom().primaryKey(),
  datasetId: uuid('dataset_id').notNull().references(() => evalDatasets.id, { onDelete: 'cascade' }),
  question: text('question').notNull(),
  referenceAnswer: text('reference_answer'),
  goldenChunkIds: uuid('golden_chunk_ids').array(),
  goldenFiles: text('golden_files').array(),
  tags: text('tags').array(),
  difficulty: text('difficulty'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({ datasetIdx: index('eval_examples_dataset_idx').on(t.datasetId) }));

export const evalRuns = pgTable('eval_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  datasetId: uuid('dataset_id').notNull().references(() => evalDatasets.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  config: jsonb('config').notNull(),
  gitSha: text('git_sha'),
  startedAt: timestamp('started_at').defaultNow().notNull(),
  finishedAt: timestamp('finished_at'),
  exampleCount: integer('example_count'),
  summary: jsonb('summary'),
}, (t) => ({ datasetIdx: index('eval_runs_dataset_idx').on(t.datasetId) }));

export const evalResults = pgTable('eval_results', {
  id: uuid('id').defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().references(() => evalRuns.id, { onDelete: 'cascade' }),
  exampleId: uuid('example_id').notNull().references(() => evalExamples.id, { onDelete: 'cascade' }),
  retrievedChunkIds: uuid('retrieved_chunk_ids').array(),
  retrievalMetrics: jsonb('retrieval_metrics'),
  answer: text('answer'),
  trace: jsonb('trace'),
  judgeScores: jsonb('judge_scores'),
  latencyMs: integer('latency_ms'),
  retrievalLatencyMs: integer('retrieval_latency_ms'),
  tokensIn: integer('tokens_in'),
  tokensOut: integer('tokens_out'),
  cacheReadTokens: integer('cache_read_tokens'),
  costUsd: doublePrecision('cost_usd'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  runIdx: index('eval_results_run_idx').on(t.runId),
  exampleIdx: index('eval_results_example_idx').on(t.exampleId),
}));
```

`db` re-exports all of `./schema` (`export * from './schema'`), so these are immediately
importable as `import { evalDatasets, ... } from '@cortex/db'`. No barrel edit needed.

**Then:** author runs the migration (§1).

---

## 3. Day 1 (afternoon) — Packages + CLI scaffold

### 3.1 `packages/evals/package.json`
```json
{
  "name": "@cortex/evals",
  "version": "1.0.0",
  "private": true,
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": { "build": "tsc --project tsconfig.json" },
  "license": "ISC",
  "packageManager": "pnpm@10.7.0",
  "dependencies": {
    "@cortex/db": "workspace:*",
    "@cortex/embeddings": "workspace:*",
    "@cortex/agent": "workspace:*",
    "@anthropic-ai/sdk": "^0.32.1",
    "p-limit": "^6.1.0",
    "p-retry": "^6.2.1"
  },
  "devDependencies": { "typescript": "^5", "@types/node": "^22" }
}
```
> Match the `@anthropic-ai/sdk` version already used by `packages/agent` — check
> `packages/agent/package.json` and pin the **same** version to avoid duplicate installs.
> `p-retry` is already a dependency of the agent package; reuse the same version.

### 3.2 `packages/evals/tsconfig.json`
Mirror another package's tsconfig (copy `packages/agent/tsconfig.json`; adjust nothing
beyond what differs — it should `extends` the root `tsconfig.base.json`).

### 3.3 `packages/evals/src/index.ts` (barrel — fill as files land)
```ts
export * from './metrics';
export * from './generate';
export * from './run-retrieval';
export * from './judge';
export * from './runner';
```

### 3.4 `apps/eval/package.json`
```json
{
  "name": "@cortex/eval-cli",
  "version": "1.0.0",
  "private": true,
  "license": "ISC",
  "packageManager": "pnpm@10.7.0",
  "dependencies": {
    "@cortex/db": "workspace:*",
    "@cortex/evals": "workspace:*",
    "commander": "^12.1.0"
  },
  "devDependencies": { "typescript": "^5", "tsx": "^4.22.3", "@types/node": "^22" }
}
```

### 3.5 Root `package.json` script
Add to `scripts` (note `dotenv -e .env.local` — required, see §0.7):
```json
"cortex:eval": "dotenv -e .env.local -- tsx apps/eval/src/index.ts"
```

### 3.6 `apps/eval/src/index.ts` (base CLI — dataset/example commands)
```ts
#!/usr/bin/env node
import { Command } from 'commander';
import { db, repositories, evalDatasets, evalExamples, eq } from '@cortex/db';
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

// dataset:generate, eval:retrieval, eval:run are registered in later sections.
// Keep program.parse() as the LAST statement of this file.
program.parseAsync();
```
> Use `parseAsync()` (not `parse()`) since actions are async. The later commands (§5.2,
> §4.3, §6.3) are added to this same file **before** the `program.parseAsync()` line.

**After §3:** author runs `pnpm install`, then can hand-seed examples (manual).

---

## 4. Day 3 — Metrics + retrieval runner

### 4.1 `packages/evals/src/metrics.ts`
Use the Notion `metrics.ts` **verbatim** — it has no external deps and is correct.
It exports `computeRetrievalMetrics`, `aggregateRetrievalMetrics`, and types
`RetrievalMetrics`, `AggregateMetrics`. (Copy from the Week 6 Notion page, Day 3 morning.)

### 4.2 `packages/evals/src/run-retrieval.ts` — REWRITTEN for real API
Do **not** use the Notion version. This uses `retrieve()` for all modes:

```ts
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
```
> Note: for `recall@10` to be meaningful you must pass `topK: 10` (→ `rerankTopK: 10`).
> The metrics fn still slices to 5 and 10 internally, so always run eval with `topK: 10`
> and let the metrics compute both @5 and @10 from one retrieval. (Running with `topK: 5`
> makes recall@10 == recall@5.)

### 4.3 CLI: `eval:retrieval` (append to `apps/eval/src/index.ts` before `parseAsync`)
```ts
import { runRetrievalEval, aggregateRetrievalMetrics } from '@cortex/evals';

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
```
**Experiments (manual, Day 3):** `pnpm cortex:eval eval:retrieval <ds-id> --mode vector|fts|hybrid|full -k 10`.

---

## 5. Day 2 — Bulk generation (build after Day 1, run after metrics exist; order in plan is fine)

### 5.1 `packages/evals/src/generate.ts`
Use the Notion `generate.ts` with these adjustments:
- Imports: `import { db, sql } from '@cortex/db';` (drop unused `chunks`, `repositories`,
  `eq` unless used). `db.execute<ChunkRow>(sql\`...\`)` returns the rows array directly in
  this repo's drizzle/postgres-js setup (see `retrieval.ts` for the same pattern — it casts
  `as unknown as RawChunkRow[]`). **Cast the result**: `const allChunks = (await db.execute(sql\`...\`)) as unknown as ChunkRow[];`
- Keep `MODEL = 'claude-sonnet-4-6'`.
- Keep the chunk-ID validation filter (drops examples referencing IDs outside the batch).
- **Add shuffle** before sending each batch (mitigates position bias called out in the
  spec's "things that trip you up"): shuffle `batch` array order in `generateExamplesForBatch`.
- Everything else (the `GENERATOR_PROMPT`, `buildBatches` grouping by file) copies verbatim.

Exports needed: `generateExamplesForBatch`, `buildBatches`, type `GeneratedExample`.

### 5.2 CLI: `dataset:generate` (append to `apps/eval/src/index.ts`)
Use the Notion version verbatim — its imports (`buildBatches`, `generateExamplesForBatch`
from `@cortex/evals`, `evalExamples` + `db` from `@cortex/db`, `pLimit`) are correct.
Keep `pLimit(3)` (rate-limit ceiling). It inserts into `evalExamples`.

**Run + curate (manual, Day 2):**
```bash
pnpm cortex:eval dataset:generate <ds-id> <repo-id> -n 55
```
Then the Postgres review/`DELETE` pass. Keep ~50 clean per repo.

---

## 6. Day 4 + Day 5 — Judge + full runner

### 6.1 `packages/evals/src/judge.ts`
Use the Notion `judge.ts` **verbatim**. It is self-contained (`@anthropic-ai/sdk`,
`p-retry`), `JUDGE_MODEL = 'claude-sonnet-4-6'`, caches the rubric via
`cache_control: { type: 'ephemeral' }`, retries on bad JSON, clamps scores.
Exports: `judgeAnswer`, `aggregateJudgeScores`, types `JudgeScores`, `AggregateJudgeMetrics`.

### 6.2 `packages/evals/src/runner.ts`
Base on the Notion `runner.ts`, with these **required fixes**:
- Imports from `@cortex/agent`: `runAgent, searchCodebase, readFile, listDirectory,
  searchGithubIssues, webSearchDef, extractRetrievedChunkIds` — all exist and are exported.
- Import `{ db, evalDatasets, evalExamples, evalRuns, evalResults, eq } from '@cortex/db'`.
- `import { execSync } from 'node:child_process';`
- **Tool set for eval determinism:** prefer the minimal, deterministic set
  `tools: [searchCodebase, readFile, listDirectory]` and **omit** `searchGithubIssues`
  and `webSearchDef`. Reasons: (a) `searchGithubIssues` needs `ctx.githubAccessToken`
  which the eval has no user for (`userId: 'eval'`), and will error; (b) web search makes
  answers non-reproducible across runs, polluting cross-config comparison. If you keep
  them, set `ctx.githubAccessToken` and accept non-determinism — not recommended.
- `ctx: { repositoryId: dataset.repositoryId, userId: 'eval' }` (matches `ToolContext`).
- `opts: { model: config.agentModel, maxIterations: config.maxIterations, totalTimeoutMs: 90_000 }`.
- Read usage as `agentResult.usage.totalInputTokens`, `.cacheReadTokens`,
  `.totalOutputTokens` (exact field names — verified).
- `extractRetrievedSnippets` does not exist — define it locally exactly as in the Notion
  page (reads `ev.output.results`, maps `{ filePath: r.file_path, content: r.content }`).
  `extractRetrievedChunkIds` is imported (do not redefine).
- Keep `computeCost` pricing constants for `claude-sonnet-4-6` (input $3 / cached $0.30 /
  output $15 per MTok).
- Keep the `percentile` helper and the `summary` aggregation (retrieval + judge + p50/p95 +
  cost) written to `evalRuns.summary`.
- `gitSha` via `execSync('git rev-parse HEAD')` wrapped in try/catch. (Spec caveat: this
  lies if the tree is dirty — author should commit before runs, or extend to also stamp
  `git status --porcelain`. Optional nicety.)

Export `runFullEval`, type `RunConfig`.

### 6.3 CLI: `eval:run` (append to `apps/eval/src/index.ts`)
Use the Notion version. `agentModel: 'claude-sonnet-4-6'`, `maxIterations: 10`,
`judgeEnabled: o.judge !== false`. Maps `--mode/-k/--rerank-k/--no-judge`.
> Note the `RunConfig.retrievalMode/topK` are persisted into `evalRuns.config` for the
> record, but the runner runs the **full agent** (which always uses `mode:'full'` inside
> `search_codebase`). The retrieval-config ablations are measured via §4 `eval:retrieval`;
> `eval:run` measures end-to-end answer quality. Keep that distinction clear in findings.

### 6.4 `apps/eval/src/validate-judge.ts` (Day 4, optional helper)
Adapt the Notion sketch. It runs the agent on 10 examples, judges, and prints answer +
scores + reasoning for manual calibration. Use the same tool set as §6.2. Wire as a
separate `tsx apps/eval/src/validate-judge.ts <datasetId> <repoId>` invocation (or add a
`judge:validate` command). Author reads output and sharpens the rubric.

**Run experiments (manual, Day 5):** the 5 `eval:run` configs on Hono, repeat FastAPI.
Save run IDs for findings.

---

## 7. Days 6-7 — API + dashboard

### 7.1 `apps/api/src/routes/evals.ts`
```ts
import { Hono } from 'hono';
import { db, evalRuns, evalResults, evalExamples, evalDatasets, repositories, eq, desc, and } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const evalsRoute = new Hono<AuthVariables>();
evalsRoute.use('*', requireAuth);

evalsRoute.get('/runs', async (c) => {
  const repoId = c.req.query('repositoryId');
  const rows = await db.select({ run: evalRuns, dataset: evalDatasets, repo: repositories })
    .from(evalRuns)
    .innerJoin(evalDatasets, eq(evalRuns.datasetId, evalDatasets.id))
    .innerJoin(repositories, eq(evalDatasets.repositoryId, repositories.id))
    .where(repoId ? eq(evalDatasets.repositoryId, repoId) : undefined)
    .orderBy(desc(evalRuns.startedAt))
    .limit(50);
  return c.json({ runs: rows });
});

evalsRoute.get('/runs/:id', async (c) => {
  const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, c.req.param('id'))).limit(1);
  if (!run) return c.json({ error: 'Not found' }, 404);
  const results = await db.select({ result: evalResults, example: evalExamples })
    .from(evalResults)
    .innerJoin(evalExamples, eq(evalResults.exampleId, evalExamples.id))
    .where(eq(evalResults.runId, run.id))
    .orderBy(evalResults.createdAt);
  return c.json({ run, results });
});
```
> Uses `requireAuth` + `AuthVariables` (the real exports), and `eq/desc/and` from
> `@cortex/db` (re-exported there). Authorization is currently scope-by-presence only;
> a stricter version would join through `workspaceMembers` to confirm the user owns the
> repo — note as a follow-up, match the existing pattern in `routes/repositories.ts`.

### 7.2 Mount in `apps/api/src/index.ts`
Add with the other imports + routes:
```ts
import { evalsRoute } from './routes/evals';
// ...
app.route('/evals', evalsRoute);
```

### 7.3 `apps/web/src/app/dashboard/evals/page.tsx` (runs list)
Adapt the Notion JSX, but:
- `'use client';`
- `import { API_URL } from '@/lib/api';` and fetch `${API_URL}/evals/runs` with
  `{ credentials: 'include' }` (matches how the client chat page calls the API — check
  `apps/web/src/app/dashboard/repositories/[id]/chat/page.tsx` for the exact pattern and
  reuse it, including any auth/error handling).
- The `/runs` response is `{ runs: [{ run, dataset, repo }] }` — destructure accordingly.
- Keep the table columns (Recall@5, MRR, Faithful, Relevant, Cite, p50, p95, $/q, Date)
  reading from `run.summary?.retrieval?.*` and `run.summary?.judge?.*`.
- Match the repo's Tailwind/styling conventions used in existing dashboard pages.

### 7.4 `apps/web/src/app/dashboard/evals/[id]/page.tsx` (run detail)
Adapt the Notion JSX: `'use client'`, `API_URL`, fetch `${API_URL}/evals/runs/${id}`.
Response `{ run, results: [{ result, example }] }`. Summary cards + misses list
(`result.retrievalMetrics?.recall_at_5 === 0`) + per-example table. Note metric JSON keys
are snake_case (`recall_at_5_mean`, etc.) inside `summary`, and per-example
`result.retrievalMetrics.recall_at_5` / `result.judgeScores.faithfulness`.

### 7.5 (Optional) compare view `/dashboard/evals/compare?a=&b=` — nice-to-have for README.

---

## 8. `docs/findings.md` (manual — template)

Author writes after Day 5 runs. Use the Notion structure: headline table (Recall@5, MRR,
Faithful, Cite, $/q per config), "why hybrid over vector", "why rerank earns its cost",
"where it still struggles" (from run-detail misses), "cost vs quality". Numbers must come
from real `eval_runs.summary` rows; reference actual run IDs. Link from README.

---

## 9. Build/verify order (agent)

1. Edit `schema.ts` (§2) → **stop, author migrates**.
2. Create `packages/evals` + `apps/eval` package.json/tsconfig, root script (§3) →
   **stop, author `pnpm install`**.
3. `metrics.ts` (§4.1), `run-retrieval.ts` (§4.2), base CLI + `eval:retrieval` (§3.6, §4.3).
4. `generate.ts` + `dataset:generate` (§5).
5. `judge.ts` (§6.1), `runner.ts` (§6.2), `eval:run` (§6.3), `validate-judge` (§6.4).
6. API route + mount (§7.1-7.2).
7. Web pages (§7.3-7.4).
8. After each TS package edit, sanity-check compile:
   `pnpm --filter @cortex/evals exec tsc --noEmit` (and `@cortex/eval-cli`).
   Run the CLI help to smoke test: `pnpm cortex:eval --help`.

## 10. Pitfalls (from spec, still apply)

- LLM-generated examples ~15-20% wrong → manual curation not optional.
- Judge prefers verbose answers → composite score is a signal, not truth.
- `pLimit(3)` ceiling for concurrent agent runs (429s); lower if rate-limited.
- `gitSha` lies on a dirty tree → commit before runs.
- n=50: treat <5pt recall deltas as noise.
- Judge may return scores as strings → `clamp01` coerces; verify if bimodal at 0/1.
- `extractRetrievedChunkIds` only counts `search_codebase` hits, not `read_file` — correct
  for "did retrieval find it", by design.
```
