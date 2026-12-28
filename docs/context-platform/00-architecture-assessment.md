# 00. Architecture assessment

Date: 2026-12-23. Code state: commit `6f749f7`. Status: planning, nothing here is implemented.

This is the first of six documents:

| Doc | Content |
|---|---|
| 00 (this one) | What exists, what works, what is broken |
| [01](01-technology-research.md) | Technology choices and sources |
| [02](02-target-architecture.md) | Target design |
| [03](03-product-roadmap.md) | Phases, gates, scope |
| [04](04-implementation-plan.md) | Tasks T01 to T30 |
| [05](05-architecture-decisions.md) | Proposed ADRs 007 to 015 |

Evidence labels used in all six: **[code]** read in the repository, **[measured]** run on 2026-12-23, **[source]** stated by a linked source, **[assumption]** still to be validated.

## 1. Summary

Cortex is a well-built question-answering app for one GitHub repository at a time. It is not yet a context platform: it has no MCP server, no re-sync, no search across repositories and no context assembly.

The base is worth keeping. Three problems must be fixed before anything is built on it:

1. The keyword half of hybrid search returns nothing for most natural-language questions.
2. The index loses information: symbol names, some source lines, and whole file types.
3. The evals cannot survive a re-index, and one metric is misnamed.

## 2. Confirmed product decisions

| Decision | Choice |
|---|---|
| Purpose | Portfolio project that its author uses every day |
| Boundary | Cortex is the context engine. The author's separate agent harness keeps rules, approvals, tasks and memory |
| Runtime | Local first for daily use, hosted demo on public repositories |
| Order of use cases | 1. reuse work across projects, 2. investigate a bug, 3. start a coding task |
| Private code | May go to Voyage, after opting out of training, with an allowlist and secret filtering |
| Constraint | No over-engineering |

## 3. What the brief assumed and what is true

| Brief | Reality | Evidence |
|---|---|---|
| MCP exists | No MCP code or dependency anywhere | [code] |
| Next.js 15 | Next.js 16.5.3, React 19.3.1 | [code] `apps/web/package.json` |
| Hybrid retrieval works | Vector and rerank work. Keyword search mostly returns nothing | [measured] section 6.1 |
| Background sync | One-time ingestion only | [code] `apps/worker/src/ingest.ts` |
| Multi-tenancy is a base to extend | Lists and new repositories use the active workspace; a repository is readable by members of its workspace | [code] `apps/api/src/middleware/auth.ts`, `packages/db/src/scope.ts` |
| Testing infrastructure | No tests, no test runner, no CI | [code] |

## 4. Inventory

| Area | Implementation | Verdict |
|---|---|---|
| Monorepo | pnpm; 5 apps (`web`, `api`, `worker`, `cli`, `eval`), 6 packages | Keep |
| API | Hono on Node; SSE; Zod on some routes | Keep |
| Web | Next.js App Router; dashboard, chat, playground, evals, usage | Keep, add one page |
| Database | Postgres 16 with pgvector, Drizzle, 8 migrations | Keep, extend |
| Queue | BullMQ on Redis; `ingestion` and `embed` | Keep for hosted only |
| Chunking | tree-sitter for TS, TSX, JS and Python; markdown by heading; config files whole | Keep, repair |
| Embeddings | Voyage `voyage-code-3`, 1024 dimensions | Keep vendor, update model |
| Keyword search | Generated `tsvector` with `websearch_to_tsquery` | Replace with BM25 |
| Fusion | Reciprocal Rank Fusion, k=60 | Keep |
| Rerank | Voyage `rerank-2`, 20 candidates to 5 | Keep approach, update model |
| Agent | Two loops (Claude, OpenAI-compatible) with a shared event contract | Keep, out of scope |
| Chat streaming | Detached generation over Redis Streams, resumable | Keep, out of scope |
| Auth | Auth.js v5 beta, GitHub OAuth, database sessions | Keep for hosted |
| Evals | Retrieval metrics, LLM judge, runs stored with git SHA | Keep, repair |
| Logs | pino with redaction, request ids | Keep |

## 5. What works and should be preserved

- **One Postgres for text, vectors and evals.** At the measured size there is no reason to add a store.
- **Honest evaluation habits.** Recorded runs, stated caveats, and a published result that hurt the original story.
- **AST-aware chunking.** The approach is right; the defects are local.
- **RRF then rerank.** Rank fusion needs no score calibration. Reranking raised MRR from 0.891 to 0.913 on the recorded Hono retrieval run (`docs/findings.md`).
- **Batching in the Voyage client.** It splits a batch that exceeds the token limit instead of failing.
- **Package boundaries.** Small packages with few dependencies between them.

## 6. Defects that new features would inherit

### 6.1 Keyword search returns nothing for most questions

`ftsSearch` uses `websearch_to_tsquery`, which joins unquoted words with AND ([PostgreSQL docs](https://www.postgresql.org/docs/current/textsearch-controls.html)). A question with eight meaningful words matches only a chunk that contains all eight.

**Probe [measured].** Eight local projects, 5,746 chunks, chunked by Cortex's own code. Queries: two existing question sets written for the documents of two of those projects. Only the 48 questions whose answer was in the index are scored. "Passage@5" means a top-5 chunk covers the answer's line.

| Method | Passage@5, own project | Passage@5, all 8 projects | Questions with no result |
|---|---|---|---|
| FTS with AND, `ts_rank_cd` (today) | 5 of 48 (10%) | 4 of 48 (8%) | 42 of 48 |
| FTS with OR, `ts_rank_cd` | 8 of 48 (17%) | 2 of 48 (4%) | 0 |
| FTS with OR, `ts_rank` | 30 of 48 (63%) | 19 of 48 (40%) | 0 |
| **BM25, same chunks** | **46 of 48 (96%)** | **46 of 48 (96%)** | **0** |

What this supports:
- Changing AND to OR is not enough. Postgres ranking functions use no corpus-wide information, so common words count as much as rare ones.
- BM25 did not get worse when the search widened from one project to eight.

What it does not support:
- The questions were written by a model from the passages, so they share words with the answers. Real questions will score lower.
- All 48 are about documentation. BM25 on code questions is untested.
- 48 is a small sample.

**Consequence for published results.** `docs/findings.md` explains the 2% FTS recall by camelCase tokenization. The AND semantics are a more likely main cause. "Hybrid does not beat vector" was therefore measured with a nearly empty keyword channel. The text should be corrected only after a recorded re-run (T30).

### 6.2 The index loses information

| Defect | Evidence |
|---|---|
| Exported declarations have no symbol name or correct kind: `extractSymbolName` does not look inside `export_statement` | [measured] 0 of 118 on Cortex's own source |
| Small top-level blocks are dropped (under 200 characters, or 100 for declarations) | [measured] 5,268 of 5,600 non-blank lines covered; 5 of 81 files have no chunk |
| `read_file` rebuilds files from chunks, so dropped lines vanish without a warning. Imports are often among them | [code] `packages/agent/src/tools/read-file.ts:41` |
| Dot-folders and `.txt` files are never indexed | [measured] they held 42 of the 90 probe answers |
| Config files are never split. The largest chunk is 80,584 characters | [measured] |
| Chunks are embedded without path or symbol | [code] `apps/worker/src/embedding.ts:32` |

### 6.3 No synchronization

- Inserts use `onConflictDoNothing` on (repository, path, start line). A second ingestion would keep old text at the same position and never remove deleted files.
- There is no route to re-sync or delete a repository.
- Jobs set no `attempts`, and BullMQ then does not retry ([docs](https://docs.bullmq.io/guide/retrying-failing-jobs)).
- `ingestion_jobs.status` is written as `queued` and never updated.

### 6.4 Evals are tied to one ingestion

- Golden answers are chunk UUIDs. Re-indexing creates new ones, so datasets break.
- `recall_at_5` is 1 if any golden chunk appears, which is hit rate. `hit_at_5` is the fraction found, which is recall. The names are swapped.
- No precision or nDCG. `retrieval_latency_ms` is always 0 in full runs.
- 45 of the 50 Hono questions were generated by a model from chunks.
- `eval:run` stores a retrieval mode that the agent's tool ignores.

### 6.5 Structural limits

- `retrieve()` takes one `repositoryId`. Cross-project search is impossible.
- Results have no provenance beyond a single score that changes meaning by mode.
- `packages/db/migrations/meta/` is ignored by git, so a fresh clone cannot run migrations.
- HNSW with a repository filter can return too few rows, because filtering happens after the index scan unless iterative scans are on.

## 7. Missing capabilities

| Capability | Needed for | Phase |
|---|---|---|
| Local folder source | Daily use, including uncommitted files | 1 |
| Incremental sync with deletion | Fresh context | 0 |
| Search across projects | Use case 1 | 0 |
| Context packs with reasons and a budget | All use cases | 1 |
| MCP server | Use from coding agents | 1 |
| Benchmark against plain file search | Proof of value | 1 |
| Commit history | Use case 2 | 2 |

## 8. What becomes debt if we build on top without fixing it

| If we skip | Then |
|---|---|
| Full document storage | Every tool that reads a file returns silent gaps |
| Stable eval anchors | Every index change destroys the benchmark |
| A scope argument in retrieval | Each new interface re-implements authorization, and one will forget |
| Provenance per result | Explanations are bolted on later and will not match the real ranking |
| Tests | Chunker and ranking fixes cannot be proven safe |

## 9. Replace, refactor, preserve

- **Replace:** Postgres FTS as the keyword channel; chunk UUIDs as golden answers; reading files from chunks.
- **Refactor:** move walking and chunking from the worker into a package; make retrieval take a scope; rename the metrics.
- **Preserve:** Postgres and pgvector, Voyage as vendor, RRF and rerank, Hono, Next.js, BullMQ for hosted ingestion, both agent loops, chat.
- **Do not add:** graph database, vector database, search engine, workflow engine, AI framework.

## 10. Size of the real workload [measured]

| | Value |
|---|---|
| Projects | 8 |
| Indexable files | 1,362 |
| Chunks | 5,774 |
| Estimated tokens (characters / 3, an overestimate) | 1.69 million |
| Time to walk and chunk everything | about 3 seconds |

The probe in 6.1 used 5,746 chunks because it left out the question sets and git-ignored notes.

This size drives the design. It is small enough for exact vector search and in-memory BM25, with no approximate index and no queue in local mode.
