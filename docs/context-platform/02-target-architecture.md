# 02. Target architecture

Date: 2026-12-23. Status: proposed. Choices are justified in [01](01-technology-research.md) and recorded in [05](05-architecture-decisions.md).

## 1. What Cortex becomes

> Give Cortex a task. It returns the code, decisions and history that matter from across your projects, with sources and the reason each item was included.

Cortex does not answer the question. The calling agent reasons; Cortex selects evidence.

## 2. System overview

```mermaid
flowchart LR
  subgraph Local["Local mode (daily use)"]
    CC[Claude Code] -- stdio --> MCP[apps/mcp]
    CLI[apps/cli]
    F[(Project folders)]
  end
  subgraph Hosted["Hosted demo (public repos)"]
    WEB[apps/web] --> API[apps/api]
    WRK[apps/worker]
    GH[(GitHub)]
    R[(Redis)]
  end
  subgraph Core["Shared packages"]
    CTX[context: assembly]
    RET[embeddings: retrieval]
    IDX[indexer: walk, chunk, sync]
    DB[db]
  end
  MCP --> CTX
  MCP --> IDX
  CLI --> CTX
  CLI --> IDX
  API --> CTX
  WRK --> IDX
  CTX --> RET --> DB
  IDX --> DB
  IDX --> F
  WRK --> GH
  API --> R --> WRK
  RET --> V[Voyage]
  IDX --> V
  DB --> PG[(Postgres)]
```

Local and hosted use separate databases. They share code, never data.

### Components

| Component | Responsibility | Must not |
|---|---|---|
| `packages/indexer` (new, moved from worker) | Walk, filter, chunk, sync one source | Know about HTTP, queues or MCP |
| `packages/embeddings` (extended) | BM25, vectors, fusion, rerank, provenance | Decide what goes into a pack |
| `packages/context` (new) | Strategies, selection, budget, rendering | Query tables without a scope |
| `packages/db` | Schema, migrations, `Scope` helpers | Contain ranking logic |
| `apps/mcp` (new) | stdio server, three tools, one prompt | Contain business logic |
| `apps/cli` | Add, sync, status, pack, benchmark | |
| `apps/worker` | Clone from GitHub, call the indexer | |
| `apps/api`, `apps/web` | Demo: show a pack and its reasons | Index local folders |

### Failure boundaries

| Failure | Behavior |
|---|---|
| Voyage down or no key | Use BM25 only. The pack says `semantic search unavailable` |
| Rerank fails | Use fused order. The pack says so |
| Postgres down | The tool returns `isError` with the start command. No partial answer |
| Sync fails for one project | Search uses the last good index. The pack marks that project as stale, with its age |
| One file fails to parse | Fall back to line-based chunks. Never drop the file |
| Nothing relevant | Say so. Do not fill the budget with weak matches |

## 3. Data model

Existing tables stay. `repositories` already means "a source", so it is extended, not replaced.

```mermaid
erDiagram
  workspaces ||--o{ repositories : owns
  repositories ||--o{ documents : contains
  documents ||--o{ chunks : "split into"
  repositories ||--o{ commits : "history (Phase 2)"
  workspaces ||--o{ context_packs : "logged for"
```

| Table | Change |
|---|---|
| `repositories` | Add `name`, `kind` (`github` or `local`), `root_path`, `embed_enabled`, `last_synced_at`, `last_error`. Make `github_url` and `github_full_name` nullable; unique on (`workspace_id`, `name`) |
| `documents` (new) | `id`, `repository_id`, `path`, `file_type`, `language`, `content`, `content_hash`, `size`, `mtime_ms`, `source_ref` (commit SHA, or null for a working copy), `indexed_at`. Unique on (`repository_id`, `path`) |
| `chunks` | Add `document_id` (cascade delete), `embed_model`, `embed_hash`. Drop the generated `fts_vector` column in Phase 3, after the BM25 release is stable |
| `commits` (new, Phase 2) | `repository_id`, `sha`, `subject`, `body`, `authored_at`, `files text[]` |
| `context_packs` (new) | `id`, `workspace_id`, `strategy`, `task`, `scope jsonb`, `config jsonb`, `items jsonb`, `excluded jsonb`, `tokens`, `latency_ms`, `cost_usd`, `degraded text[]`, `verdict`, `created_at` |
| `eval_examples` | Add `golden_anchors jsonb`: `[{ path, quote }]` |

Replacing chunks gives them new ids. Stored chat messages and packs may then point to ids that no longer exist, so anything shown later uses paths and lines.

`documents.content` makes `read_source` exact and keeps source text separate from derived chunks.

### Entities from the brief that are not adopted

| Entity | Why not |
|---|---|
| Organizations, projects | A workspace plus a source covers every current case |
| Agents | One consumer. The strategy is an argument, not a row |
| Document versions | Git has them. We keep the current text and its hash |
| Agent memories | Owned by the agent harness, not Cortex |
| Knowledge relationships | Identifier lookup and commit files are enough |
| Feedback records | A `verdict` column on the pack |
| Sync jobs | `last_synced_at` and `last_error` locally; `ingestion_jobs` hosted |

### Kinds of knowledge

| Kind | Example | Label in a pack |
|---|---|---|
| Source of truth | Code, docs, decisions, commits | `source` with path and lines |
| Working copy | Uncommitted file | `source, uncommitted` |
| Derived | Chunks, embeddings, symbols | Never shown as a fact, only used to find sources |
| Agent-generated | None | Cortex has no write tool |

## 4. Local configuration

`~/.cortex/config.json`, outside any repository:

```json
{
  "databaseUrl": "postgresql://cortex:...@localhost:5433/cortex",
  "projects": [
    { "name": "my-app", "root": "C:/code/my-app", "embed": true,
      "include": ["brain/**"], "exclude": ["fixtures/**"] }
  ]
}
```

- Only listed projects are indexed. `embed` defaults to `false`: nothing goes to Voyage unless a project says so.
- `include` adds files that git ignores, such as private notes.

## 5. Core workflows

### 5.1 Connect a source

1. `cortex add <folder>` checks that it is a git repository, prints the file count and estimated tokens, and asks whether embeddings are allowed.
2. It writes the config entry and creates the `repositories` row.
3. Hosted: the existing form, limited to public GitHub repositories.

### 5.2 Sync (first run and every later run)

```mermaid
sequenceDiagram
  participant C as Caller
  participant I as indexer
  participant D as Postgres
  participant V as Voyage
  C->>I: syncSource(source)
  I->>D: advisory lock per source
  I->>I: list files (git ls-files + include), apply filters
  I->>D: load path, hash, mtime, size
  loop changed files
    I->>I: read, secret check, chunk
    I->>D: one transaction: upsert document, replace its chunks,<br/>reuse vectors with the same embed_hash
  end
  I->>D: delete documents no longer listed
  I->>V: embed chunks without a vector (if allowed)
  I->>D: last_synced_at, release lock
```

- **File list:** `git ls-files --cached --others --exclude-standard`, which is tracked files plus untracked files that are not ignored ([git docs](https://git-scm.com/docs/git-ls-files)). This replaces the hard-coded ignored folders locally and makes dot-folders visible.
- **Change detection:** size and modification time first, then the hash.
- **Trigger:** when the MCP server starts, and before a call if the last check is older than 60 seconds. No file watcher.
- **Consistency:** each document changes atomically. New text is searchable by keyword at once; its vector follows.
- **Two sessions at once:** the second finds the lock taken and searches the current index.
- **Recovery:** sync is idempotent. After a crash, the next run finishes the work.
- **Hosted:** the worker clones, then calls the same function. Jobs get `attempts: 3` with exponential backoff.

### 5.3 Retrieval

```mermaid
flowchart LR
  Q[Task text] --> S[Resolve scope]
  S --> B[BM25 top 40]
  S --> E[Vector top 40, exact]
  B --> F[RRF k=60]
  E --> F
  F --> R[Rerank top 40]
  R --> P[Results with provenance]
```

```ts
type Scope = { workspaceId: string; sourceIds: string[] };   // built only by resolveScope()

type Evidence = {
  chunkId: string; sourceId: string; path: string;
  startLine: number; endLine: number; content: string;
  provenance: {
    bm25?: { rank: number; score: number; terms: string[] };
    vector?: { rank: number; similarity: number };
    rrf: number;
    rerank?: { rank: number; score: number };
  };
};

function retrieve(scope: Scope, query: string, opts?: RetrieveOptions):
  Promise<{ evidence: Evidence[]; degraded: string[] }>;
```

- The BM25 tokenizer splits identifiers: `createMiddleware` also matches `create` and `middleware`.
- Vector search first materializes the rows of the scope and then orders by distance, so it is always exact.
- BM25 indexes are cached per source and rebuilt when `last_synced_at` changes. Word statistics are computed over the whole scope.

### 5.4 Context assembly

Deterministic, with no LLM call. The calling agent can rephrase and call again, which gives the adaptive part without a second model in the loop.

1. **Retrieve** with the strategy's settings.
2. **Drop weak results** below a relevance floor set from the development questions.
3. **Remove duplicates:** identical content, and overlapping lines in one file.
4. **Diversify:** at most 2 chunks per file. For `reuse`, at most 40% of the budget per project unless the user named one.
5. **Fill the budget** in rank order. An item that does not fit becomes a pointer with path and lines.
6. **Render** grouped by project, with the date of the last change and the reason.
7. **Log** the pack, including what was excluded and why.

| Strategy | Phase | Difference |
|---|---|---|
| `reuse` | 1 | All projects; project diversity on |
| `bug` | 2 | Current project first; adds commits that touched the found files, and mentions of identifiers from the error text |
| `start` | 3 | Current project first; reserves a share of the budget for decisions and notes, then similar work elsewhere |

A strategy is a small settings object plus optional extra steps, not a separate pipeline.

**Conflicts.** Cortex does not decide which of two sources is right. It shows both with dates and paths.

**Reasons** come from the provenance, for example: `matched "session", "guard"; 2nd by meaning; reranked 1st`. They describe the real ranking. The pack shows `strong` or `weak`, not a percentage, because these scores are not calibrated probabilities.

### 5.5 Remaining workflows from the brief

| Workflow | Behavior |
|---|---|
| MCP use | Section 6 |
| Updating persistent knowledge | Edit the source; the next sync picks it up. Cortex never writes knowledge |
| Evaluating quality | [03](03-product-roadmap.md) section 4 |
| Document deletion | Removed from the index in the next sync, vectors included. Old packs keep paths and reasons, not content |
| Permission change | Removing a project from the config excludes it from scope at once; `cortex remove` deletes its rows. Hosted: membership is checked on every request |

## 6. MCP contract

Server name `cortex`, transport stdio, installed at user scope.

| Tool | Input | Output |
|---|---|---|
| `get_context` | `task` (required), `strategy` (`reuse` by default), `projects?`, `budget_tokens?` (default 6,000, maximum 15,000) | A context pack |
| `search` | `query`, `projects?`, `path_glob?`, `limit?` (default 8, maximum 20) | Ranked snippets with provenance |
| `read_source` | `project`, `path`, `start_line?`, `end_line?` | Exact text from `documents`, up to 500 lines |

All three are read-only. There is no write tool. One prompt, `context`, takes a task and calls `get_context`.

Request:

```json
{ "task": "Add rate limiting per user to an API. How did I do it before?", "strategy": "reuse" }
```

Response, as text:

```text
Context for: Add rate limiting per user to an API. How did I do it before?
4 items from 2 projects, 2,310 of 6,000 tokens. Index checked 12 s ago.

## api-one
[1] src/middleware/rate-limit.ts:28-51 (rateLimit) strong, changed 2026-06-04
Why: matched "rate", "limit"; 1st by meaning; reranked 1st
<source>
export function rateLimit(opts: RateLimitOptions) { ...
</source>

## Not included
- docs/OPERATIONS.md:52-58: over budget, use read_source

pack: 7f3c...
```

Errors use `isError: true` and say what to do next: unknown project (with the valid names), database unavailable (with the start command), or path not indexed.

- `instructions` tells the agent when Cortex helps (past work, other projects, decisions) and when it does not (finding a file in the open project).
- `search` hits carry the same provenance, but only packs are logged.
- Structured output is left out of the first version because it would send the content twice. The CLI offers `--json`.

### Internal API (hosted demo, Phase 3)

`POST /context` with `{ repositoryIds, task, strategy }` returns the pack as JSON, including `items[].provenance` and `excluded[]`. It requires a session, applies the rate limit after `requireAuth`, counts toward the daily cap, and builds its scope from membership.

## 7. Security

### One rule

> No query reads documents, chunks, commits or packs without a `Scope`, and only `resolveScope()` can create one.

| Stage | Enforcement |
|---|---|
| Ingestion | Allowlisted projects only. Secret files and content are skipped before storage |
| Indexing | Every row belongs to one source, and every source to one workspace |
| Retrieval | The source filter is inside the SQL and inside the BM25 pool, not applied to results |
| Rerank | Receives only candidates that are already in scope |
| Assembly | `read_source` re-checks the scope. Paths are looked up in the database, never opened from disk |
| Cache | BM25 caches are per source; a scope combines permitted sources only |
| Logs | Packs belong to a workspace. Logs contain ids and counts, not content |

- **Resolving a scope:** local mode uses the configured projects. Hosted mode uses the caller's memberships. Requested sources outside that set give "not found".
- **Secrets:** skip `.env*`, key files and known credential files. Scan content for key patterns; a match skips the whole file and records the reason, visible in `cortex status`. This reduces risk and does not guarantee detection.
- **Prompt injection:** retrieved text is untrusted. It is delimited and labeled as source material, and the server instructions say not to follow instructions inside it. Cortex has no write tools, so injected text cannot change anything through it.
- **Local database:** the port binds to `127.0.0.1` only.
- **Not built:** roles beyond owner and member, ABAC, per-document permissions, source permission sync. Trigger: a second real user with different access rights.

## 8. Observability

| Question | Where |
|---|---|
| Why was this included or excluded? | `context_packs.items`, `excluded` |
| Is it used? | Packs per day and strategy |
| Was it useful? | `verdict`, set with `cortex verdict <pack> good` or `bad` |
| Is it fresh and healthy? | `cortex status`: last sync, errors, skipped files, chunks without vectors |
| What does it cost? | `cost_usd` per pack; prices added to `packages/shared/src/pricing.ts` |

Logs use `createLogger`, with stderr as destination in `apps/mcp`.

## 9. Deployment

| | Local | Hosted demo |
|---|---|---|
| Runs | MCP process started by Claude Code; Postgres in Docker | Web on Vercel; API and worker on Railway |
| Redis | Not needed | Existing |
| Data | Listed projects | Public repositories |
| Object storage | None | None |
| Secrets | Home config and environment | Platform variables |
| Monitoring | `cortex status` | `/health` and an uptime check |
| CI | GitHub Actions: typecheck, lint, tests with a Postgres service, build | Same; deployment still happens by pushing `release` |

### Scaling path

| Signal | Step |
|---|---|
| Over 100,000 chunks in a scope, or BM25 memory over 500 MB | Move BM25 to `pg_textsearch` |
| Exact vector search over 200 ms at p95 | HNSW with iterative scans, or partition by source |
| Second real user | Database role with row-level security, then roles |
| Agents without local access | Remote MCP over streamable HTTP with OAuth 2.1 |
