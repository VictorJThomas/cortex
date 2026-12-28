# Cortex

> Ask any GitHub repository a question. Get answers with citations.

![The repository page for honojs/hono: the file tree and a source file with its chunk boundaries](docs/images/hero-1.png)

Cortex is a developer documentation assistant. Paste a GitHub URL, wait for indexing, then ask conversational questions about the codebase — how a feature works, where a symbol is defined, what changed in recent issues. Cortex retrieves relevant chunks with hybrid search + reranking, runs a multi-step agent that can read files and search issues, and returns answers with file-and-line citations that link back to GitHub.

**Live demo:** [cortex-kappa-orcin.vercel.app](https://cortex-kappa-orcin.vercel.app/) 

## Why this exists

Most "chat with your code" projects stop at "I wired up RAG and it kind of works." Cortex is the version with evals: a hand-curated question set, scored on retrieval recall, MRR, answer faithfulness, and citation accuracy, with every architectural choice backed by a measured delta. Full methodology and the honest failure analysis live in [`docs/findings.md`](docs/findings.md).

## How it works

![Architecture](docs/images/architecture.svg)

Three stages:

1. **Ingestion** — Clone the repo, parse with tree-sitter (WASM) for AST-aware chunking on TS/JS/Python; SQL chunked by statement; markdown chunked by heading. Embed with Voyage `voyage-code-4` (1024d). Store the chunks and their vectors in Postgres with `pgvector`.
2. **Retrieval** — Hybrid: exact vector search + BM25 keyword search (computed in the application), each returning 40 candidates, fused via Reciprocal Rank Fusion (k=60), then the top 40 reranked by Voyage `rerank-3` down to the top 5. The recorded results below were made with Postgres full-text search (FTS) in place of BM25.
3. **Agent** — Claude `claude-sonnet-4-6` runs a tool-use loop with 5 tools: `search_codebase`, `read_file`, `list_directory`, `search_github_issues`, `web_search`. Streams over SSE. Caches the system prompt + tool definitions to cut cost across a conversation.

## Results

These are recorded runs, made with the Voyage models in use at the time: `voyage-code-3` and `rerank-2`. **Hit rate at 5** is 1 for a question when any expected passage is in the top 5; earlier versions of this README and [`docs/findings.md`](docs/findings.md) call it recall@5. **Recall at 5** is the share of the expected passages found there, which they call Hit@5.

On a 50-question hand-curated eval set for [`honojs/hono`](https://github.com/honojs/hono) (1,585 chunks):

**Retrieval layer** (`eval:retrieval`, k=10):

| Config                 | Hit rate at 5 | Hit rate at 10 | MRR   | Recall at 5 |
|------------------------|---------------|----------------|-------|-------------|
| Full (hybrid + rerank) | 96.0%         | 98.0%          | 0.913 | 89.0%       |
| Hybrid only            | 94.0%         | 96.0%          | 0.864 | 85.7%       |
| Vector only            | 96.0%         | 96.0%          | 0.891 | 87.7%       |
| FTS only               | 2.0%          | 2.0%           | 0.010 | 2.0%        |

**End-to-end** (production config, Claude agent, n=50):

| Hit rate at 5 | MRR   | Faithful | Cite | p50    | $/query |
|---------------|-------|----------|------|--------|---------|
| 92.0%         | 0.885 | 0.71     | 0.79 | 105.5s | $0.075  |

Every answer carries its own receipt — model, cost, latency, agent turns, and prompt-cache hit rate:

![Answer with per-response cost and cache footer](docs/images/hero-2.png)

An honest result worth noting: hybrid did **not** beat vector-only here — the dataset is semantic-heavy and Postgres FTS misfires on camelCase identifiers (2% hit rate at 5), so rank fusion can only dilute a near-perfect vector ranking. Reranking earns its place on ranking quality (MRR 0.891→0.913), not hit rate at 5. Where the system still struggles (deep multi-hop type-graph questions hitting the token budget) is documented in [`docs/findings.md`](docs/findings.md).

**Cross-repo: Python at scale ([`fastapi/fastapi`](https://github.com/fastapi/fastapi), 13,054 chunks).** A 56-question set run end-to-end through the **DeepSeek** agent (the provider-agnostic loop running an OpenAI-compatible model unchanged), n=56:

| Repo / model                    | Chunks | Hit rate at 5 | Hit rate at 10 | MRR   | Faithful | Cite | p50   | $/query |
|---------------------------------|--------|---------------|----------------|-------|----------|------|-------|---------|
| hono / claude-sonnet (headline) | 1,585  | 92.0%    | —         | 0.885 | 0.71     | 0.79 | 105.5s| $0.075  |
| fastapi / deepseek-v4-flash     | 13,054 | 62.5%    | 75.0%     | 0.545 | 0.51     | 0.54 | 33.8s | $0.047  |

This is not apples-to-apples — two variables move at once: an 8× larger Python corpus **and** a cheaper, weaker agent model. The lower hit rate and faithfulness reflect both, not a Python-specific ceiling (the retrieval figures here are agent-driven, extracted from the model's `search_codebase` calls). What it does demonstrate: Cortex ingests and answers over a large real-world Python codebase, and the agent loop swaps Anthropic for an OpenAI-compatible provider with no application-code change — at ~1.6× lower cost and ~3× lower latency per query. A same-model FastAPI run is future work.

## Stack

- **Frontend:** Next.js (App Router), Tailwind — Vercel
- **API:** Hono on Node.js — Railway
- **Worker:** BullMQ background processor — Railway
- **DB:** Postgres + pgvector — Neon
- **Cache/Queue:** Redis — Upstash
- **LLM:** Anthropic `claude-sonnet-4-6` with prompt caching
- **Embeddings:** Voyage `voyage-code-4` (1024d) + `rerank-3` ([ADR-014](docs/adr/014-newer-voyage-models.md))
- **Auth:** Auth.js v5, GitHub OAuth
- **Streaming:** custom SSE + custom React hook (no AI SDK dependency)

## Architecture decisions

The non-obvious calls, each a short writeup in [`docs/adr/`](docs/adr/):

- [ADR-001](docs/adr/001-voyage-over-openai-embeddings.md): Voyage `voyage-code-3` over OpenAI embeddings
- [ADR-002](docs/adr/002-hybrid-retrieval-rrf.md): Hybrid retrieval via RRF, not weighted scores (amended by 010)
- [ADR-003](docs/adr/003-ast-chunking.md): AST-aware chunking over recursive character splitting
- [ADR-004](docs/adr/004-hono-over-next-api.md): Hono on Node over Next.js API routes
- [ADR-005](docs/adr/005-custom-sse.md): Custom SSE + React hook over Vercel AI SDK
- [ADR-006](docs/adr/006-pgvector-over-dedicated.md): Postgres pgvector over a dedicated vector DB
- [ADR-007](docs/adr/007-context-engine-not-memory.md): A context engine, not a memory system
- [ADR-008](docs/adr/008-local-and-hosted-modes.md): One codebase, local and hosted modes
- [ADR-009](docs/adr/009-postgres-exact-vector-search.md): Postgres everywhere, exact vector search
- [ADR-010](docs/adr/010-bm25-in-process.md): BM25 in process instead of Postgres full-text search
- [ADR-011](docs/adr/011-deterministic-context-assembly.md): Context assembly by rules, without a model
- [ADR-012](docs/adr/012-mcp-over-stdio.md): MCP over stdio with three read-only tools
- [ADR-013](docs/adr/013-required-scope.md): Authorization through a required scope
- [ADR-014](docs/adr/014-newer-voyage-models.md): Newer Voyage models (updates 001)
- [ADR-015](docs/adr/015-value-against-file-search.md): Value is proven against plain file search
- [ADR-016](docs/adr/016-evidence-map-over-dependency-graph.md): Evidence map instead of a dependency graph
- [ADR-017](docs/adr/017-recorded-public-demo.md): Recorded public demo without sign-in

## Quickstart (local development)

```bash
# Prereqs: Node 22+, pnpm, Docker
git clone https://github.com/VictorJThomas/cortex
cd cortex
pnpm install

# Postgres + Redis
docker compose up -d

# Env: copy template, fill ANTHROPIC_API_KEY, VOYAGE_API_KEY, GitHub OAuth
cp .env.example .env.local

# Migrate
pnpm --filter @cortex/db db:migrate

# Run each service in its own terminal:
pnpm --filter web dev               # web on :3000
pnpm --filter @cortex/api dev       # api on :3001
pnpm --filter @cortex/worker dev    # ingestion worker
```

Open `http://localhost:3000`, sign in with GitHub, add a public repo, wait for ingestion (~3-5 min for a typical TS project), and start asking.

## Local mode and MCP server

Cortex also indexes folders on your computer, into a local Postgres, and serves
them to Claude Code (or another MCP client that supports stdio) through three
read-only tools: `get_context`, `search` and `read_source`. Embeddings are off
unless a project turns them on, so by default no file text is sent to Voyage.
What an agent reads through the tools goes to that agent's model provider.

```bash
docker compose up -d postgres
pnpm cortex add <folder>
pnpm cortex sync
```

Setup, the MCP registration command and the benchmarks are in
[`docs/local-use.md`](docs/local-use.md).

## Project status

Cortex is a portfolio project, not a venture. It's stable, the evals are reproducible, and it's deployed publicly. Not actively adding features, but happy to discuss the approach.

## Contact

Built by Victor Jose Thomas. Currently exploring senior / founding AI engineering roles. Reach me at [victorjthomas10@gmail.com](mailto:victorjthomas10@gmail.com).

## License

MIT
