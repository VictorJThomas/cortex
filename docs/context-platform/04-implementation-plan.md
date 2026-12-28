# 04. Implementation plan

Date: 2026-12-23. Self-contained: a new session can start here. Design in [02](02-target-architecture.md), gates in [03](03-product-roadmap.md).

## Goal

Turn Cortex from question answering over one GitHub repository into a context engine: given a task, return the relevant code, decisions and history from across projects, with sources and reasons, over MCP. Local first; the hosted app becomes a demo.

## Constraints

- No over-engineering. No new infrastructure and no connector beyond those listed here.
- Work on `feat/`, `fix/` or `chore/` branches. Pushing `release` deploys production; only the author decides that.
- Migrations are forward-only. Run them on a non-local database only when the author asks.
- Compute cost only through `packages/shared/src/pricing.ts`.
- New dependencies need approval. This plan asks for two, both only in `apps/mcp`: `@modelcontextprotocol/server` and `zod` 4. The UI plan lists its own in [06](06-ui-ux-plan.md).
- Private project names, questions and pack contents never enter tracked files.
- Checks before each commit: typecheck, web lint, web build when affected, and `pnpm test` once T01 exists. A change must add no new failure.

## Dependency map

```mermaid
flowchart LR
  T01 --> T03 --> T04 & T05
  T01 --> T02 & T06 & T09
  T04 & T05 & T06 --> T07 --> T08
  T06 & T09 --> T10
  T06 --> T11
  T07 & T10 --> T13 --> T14 --> T18
  T10 --> T15 --> T16 --> T17
  T13 --> T17
  T11 & T12 & T15 --> T18
  T17 & T18 --> T19 --> T20
  T20 --> T21 & T22 --> T23 --> T24
  T20 --> T25 --> T26
  T20 --> T27 --> T28 --> T29 --> T30
```

Can run in parallel: {T02, T03, T06, T09}, then {T04, T05, T11}, then {T21, T22}, and {T25, T27}. T12 is the author's work and can start today.

Sizes: S is one short session, M one full session, L two or more.

---

## Phase 0: Trustworthy index

### T01. Tests and CI (S)
- Root `package.json`: `test` as `tsx --test "packages/**/*.test.ts" "apps/**/*.test.ts"`, plus `typecheck` and `lint`.
- `.github/workflows/ci.yml`: install, typecheck, lint, test with a `pgvector/pgvector:pg16` service, web build.
- Stop ignoring `packages/db/migrations/meta/` in `.gitignore` and commit it, so a fresh clone can migrate.
- Fix the existing failures first: the `apps/eval` typecheck (set `moduleResolution` to `bundler`) and the 19 web lint errors. No suppressions.
- **Accept:** CI is green on a branch; a deliberately failing test turns it red.

### T02. Access rules audit (S)
- Check every route in `apps/api/src/routes` for authentication, membership, ownership of referenced ids, rate limit and spend cap.
- Lists and new repositories use the active workspace (`c.get('workspaceId')`).
- Sign-in requests only the GitHub scopes the public demo needs.
- **Accept:** a test calls every content route as a non-member and gets 404; the route list is in the test, so a new route without an entry fails.

### T03. Create `packages/indexer` (S)
- Move `apps/worker/src/{walker,chunker}.ts`, `chunking/` and `grammars/` there. The worker imports them. No behavior change.
- Resolve the grammar path relative to the package; check it in the worker's Docker image.
- **Accept:** a snapshot of the chunks of `packages/` is identical before and after.

### T04. Repair chunking (M)
- `extractSymbolName` and `nodeTypeToKind`: for `export_statement`, use its `declaration` child. Handle default exports.
- Merge small top-level nodes into the neighboring chunk instead of dropping them.
- On a parse failure or unsupported language, fall back to line-based chunks.
- Split every chunk above 4,000 characters, including config files and single long lines.
- **Accept:** a property test over the repository shows that every non-blank line is covered; at least 95% of named exports have a name; no chunk exceeds 8,000 characters.

### T05. File selection and secrets (M)
- `listFiles(root, { include, exclude })` using `git ls-files -z --cached --others --exclude-standard`, plus `include` globs. Keep the existing walker as a fallback for folders without git.
- Add `.txt`. Accept dot-folders that git tracks. Always skip `.git`, lock files, files over 1 MB and binaries.
- Do not follow symbolic links that leave the root. Compare real paths on Windows with `realpathSync.native`.
- `secrets.ts`: blocked file names and content patterns. Returns a reason, never the match.
- Store paths with forward slashes.
- **Accept:** fixtures with a fake key, an ignored note, a tracked dot-folder and an escaping link behave as specified.

### T06. Migration 0008 (S)
- Tables and columns from [02](02-target-architecture.md) section 3, except `commits`. Additive; new `chunks` columns are nullable.
- `0008_down.sql` is not needed: forward-only, and old code ignores the new columns.
- `resolveScope()` and the `Scope` type go in `packages/db/src/scope.ts`. Give `Scope` a private brand so it cannot be built elsewhere.
- **Accept:** applies to an empty database and to a copy with 0007 data; old code still runs.

### T07. Incremental sync (L)
- `syncSource(source, { files })` in `packages/indexer/src/sync.ts`, as in [02](02-target-architecture.md) section 5.2. Advisory lock per source; one transaction per document.
- `embed_hash` is the hash of model name plus embedded text. Reuse a stored vector when it matches.
- The worker calls it after cloning. Set `attempts: 3` with exponential backoff, and update `ingestion_jobs`. Job data carries ids only.
- **Accept:** integration tests for add, edit, rename, delete, unchanged (zero writes), crash in the middle then rerun, and two syncs at once.

### T08. Exact file reading (S)
- `packages/agent/src/tools/read-file.ts` and `list-directory.ts` read `documents`. Fall back to chunks for sources not yet re-synced, with a visible note.
- **Accept:** output equals the file for every file in the repository.

### T09. BM25 (M)
- `packages/embeddings/src/bm25.ts`: tokenizer with identifier splitting, light stemming and stop words; inverted index per source; scoring over a set of sources with k1 = 1.2 and b = 0.75. Symbol counts three times, path once.
- LRU cache of source indexes with a memory limit.
- **Accept:** a hand-computed scoring example matches; the 48-question probe reaches 90% passage@5; memory and query time are recorded for 5,800 and 13,000 chunks.

### T10. Scoped retrieval (M)
- New `retrieve(scope, query, opts)` returning `{ evidence, degraded }` with provenance. Channels: BM25, exact vector, or both; rerank optional.
- Exact vector query: `WITH s AS MATERIALIZED (SELECT id, embedding FROM chunks WHERE repository_id = ANY(...)) SELECT ... ORDER BY embedding <=> $1 LIMIT 40`.
- Update callers: the search tool, `/retrieve`, the CLI and evals. Keep the `fts` mode only as a named baseline for evals.
- **Accept:** isolation tests; if Voyage fails, results still arrive with `degraded` set; latency recorded at 13,000 chunks.

### T11. Eval repair (M)
- Resolve `golden_anchors` (path and quote) to current chunks at run time. An anchor that no longer resolves is reported, not scored as a miss.
- Rename the metrics: `hit_rate_at_k` (any found) and `recall_at_k` (share found). Add precision and nDCG@10. Read old stored runs through a mapping, and do not rewrite them.
- **Accept:** unit tests with known values; re-indexing does not change a score.

---

## Phase 1: Reuse packs over MCP

### T12. Write 30 questions (author, M)
- Format and split in [03](03-product-roadmap.md) section 4. File: `~/.cortex/evals/reuse.json`.
- **Accept:** 30 questions, 25 with anchors that exist, written before any Cortex result was seen.

### T13. CLI for local sources (M)
- `cortex add`, `remove`, `sync [name]`, `status`. Config in `~/.cortex/config.json`, validated.
- On first use, create one local user and one workspace; every local source belongs to it.
- Bind the ports in `docker-compose.yml` to `127.0.0.1`. The compose Redis is optional locally.
- **Accept:** all listed projects sync; `status` shows counts, age, errors and skipped files; `remove` leaves no rows.

### T14. Voyage update (S)
- **Precondition, confirmed by the author:** training opt-out is active.
- `voyage-code-4` and `rerank-3`, with names in one constants file and prices in `pricing.ts`.
- Embed `project > path > symbol`, a blank line, then the content.
- Only sources with `embed_enabled` are sent. Queries filter by `embed_model`.
- **Accept:** a test with a fake client proves that a source with `embed: false` is never sent, for embedding or for reranking.

### T15. Context assembly (L)
- `packages/context/src/{assemble,strategies,render}.ts`, as in [02](02-target-architecture.md) section 5.4. `assemble` is a pure function over evidence.
- A rerank call may include only content from sources with `embed_enabled`. Mixed scopes keep the other sources in fused order.
- **Accept:** unit tests for budget, duplicates, diversity, relevance floor, empty result and stable output for equal input.

### T16. Pack log (S)
- Write `context_packs` without content: chunk ids, paths, lines, reasons, exclusions, tokens, latency, cost. A failed write must not fail the pack.
- `cortex pack <task>`, `cortex why <pack>`, `cortex verdict <pack> good|bad`.
- **Accept:** `why` explains every included and excluded item.

### T17. MCP server (M)
- **First step, before the tools:** a one-tool server on SDK v2, connected to Claude Code on Windows. If it fails, use the v1 SDK, which is still maintained, and record it in ADR-012.
- `apps/mcp`: three tools and one prompt, as in [02](02-target-architecture.md) section 6. Logs go to stderr. Sync check on start and when older than 60 seconds.
- Document installation: `claude mcp add --scope user --transport stdio cortex -- node <repo>/node_modules/tsx/dist/cli.mjs <repo>/apps/mcp/src/index.ts`. Do not start it through `pnpm run`, which prints to stdout.
- **Accept:** contract tests through an MCP client for success and each error; a test that stdout has only protocol messages; confirmed output limits; a real pack in Claude Code.

### T18. Retrieval benchmark (M)
- `cortex bench retrieval`: BM25, vector, hybrid, hybrid with rerank; with and without the path prefix; old and new embedding model.
- Development questions only. Choose the relevance floor and candidate counts here, then freeze them.
- **Accept:** a results file with configuration, git SHA, counts and latency.

### T19. Agent benchmark (M)
- `cortex bench agent`: conditions A, B and C from [03](03-product-roadmap.md) section 4, headless Claude Code, isolated settings, shuffled order, resumable, with a spending limit.
- Blind grading: answers shown without the condition name.
- Check the current headless flags in the official docs first.
- **Accept:** a dry run on 2 development questions shows that A cannot reach Cortex and that B sends nothing to Voyage.

### T20. Gate 1 (S)
- Run the holdout once. Apply the decision rule. Write a report without private names.
- **Accept:** a recorded pass or stop, and the author's decision.

---

## Phase 2: Bug investigation (only after Gate 1)

### T21. Commit history (M)
- Migration 0009 (`commits`). Sync the last 1,000 commits per source: subject, body, date, changed files. Incremental; rewritten history is handled by deleting unreachable SHAs. Commit text goes through the secret check.
- Hosted clones use `--depth 1`, so this is local only.
- **Accept:** tests for new commits, amended commits and an empty repository.

### T22. Identifier mentions (S)
- Extract identifiers and file paths from an error or stack trace; look them up in the BM25 index and in `chunks.symbol_name`.
- **Accept:** a fixture stack trace gives the right files.

### T23. `bug` strategy (M)
- Current project first, commits that touched the found files, identifier mentions, then other projects.
- **Accept:** assembly tests; a pack shows related commits with dates.

### T24. Fix replay (M)
- From at least 15 past `fix` commits: index the parent commit, use a symptom description that does not name the changed files, and check whether a changed file is in the pack. Future commits must be excluded from the index.
- **Accept:** keep or remove decision from [03](03-product-roadmap.md) Phase 2.

---

## Phase 3: Task start and demo (only after Gate 1)

### T25. `start` strategy (S)
- Budget shares for decisions, code and other projects as settings.
- **Accept:** assembly tests.

### T26. Commit replay for `start` (M)
- Same method as T24, on `feat` commits, sharing its code. If Phase 2 was skipped, build that code here.
- **Accept:** the share of changed files found, compared with `reuse`.

### T27. `POST /context` (S)
- As in [02](02-target-architecture.md) section 6. Mount the rate limit after `requireAuth`; count cost toward the cap.
- **Accept:** isolation, rate limit and cap tests.

### T28. Demo page (M), specified as U13 in [06](06-ui-ux-plan.md)
- Replace the playground page with a pack view: items by project, reasons, exclusions, tokens. Keep the old page file aside.
- **Accept:** works with a keyboard, on mobile, and in empty, error and degraded states.

### T29. Hosted release (M, author present)
- Check services, database host, pgvector version and applied migrations. Back up, migrate, re-sync the public repositories, then check `/health`, sign-in, one pack and one chat.
- **Accept:** smoke test passed; rollback steps confirmed beforehand.

### T30. Publish (M)
- Re-anchor the Hono dataset and record new retrieval runs. Correct the FTS explanation in `docs/findings.md` using those runs.
- Update the README. Move accepted ADRs to `docs/adr/`. After two weeks without problems, the next migration drops `fts_vector`, and the `fts` eval mode goes with it.
- **Accept:** every number names its run.

---

## Test strategy

| Type | Covers | Tasks |
|---|---|---|
| Unit | Chunker, BM25, metrics, assembly, secrets | T04, T05, T09, T11, T15 |
| Integration | Sync, scope and retrieval on real Postgres | T07, T10 |
| Migration | Empty database and 0007 data | T06, T21 |
| Isolation | Two workspaces with the same text; every read path | T02, T10, T27 |
| Contract | MCP tools, errors, clean stdout | T17 |
| Reliability | Crash, rerun, two syncs, Voyage down, database down | T07, T10, T17 |
| Load | 13,000 chunks; 5 calls at once | T09, T10 |
| Retrieval regression | 48-question probe (kept private) and Hono; CI uses a small public fixture | T09, T18 |
| End to end | Claude Code locally; smoke test hosted | T17, T29 |

## Out of scope

Everything in [03](03-product-roadmap.md) section 3, changes to the chat agent loops, and major dependency upgrades (tracked separately).
