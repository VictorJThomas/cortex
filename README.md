# Cortex

> Ask any GitHub repository a question. Get answers with citations.

![Cortex — chat with citation links](docs/images/hero-1.png)

Cortex is a developer documentation assistant. Paste a GitHub URL, wait for indexing, then ask conversational questions about the codebase — how a feature works, where a symbol is defined, what changed in recent issues. Cortex retrieves relevant chunks with hybrid search + reranking, runs a multi-step agent that can read files and search issues, and returns answers with file-and-line citations that link back to GitHub.

**Live demo:** [cortex-kappa-orcin.vercel.app](https://cortex-kappa-orcin.vercel.app/) · **90s walkthrough:** {{LOOM_URL}}

## Why this exists

Most "chat with your code" projects stop at "I wired up RAG and it kind of works." Cortex is the version with evals: a hand-curated question set, scored on retrieval recall, MRR, answer faithfulness, and citation accuracy, with every architectural choice backed by a measured delta. Full methodology and the honest failure analysis live in [`docs/findings.md`](docs/findings.md).

## How it works

![Architecture](docs/images/architecture.svg)

Three stages:

1. **Ingestion** — Clone the repo, parse with tree-sitter (WASM) for AST-aware chunking on TS/JS/Python; markdown chunked by heading. Embed with Voyage `voyage-code-3` (1024d). Index in Postgres with `pgvector` (HNSW) + a generated `tsvector` (FTS).
2. **Retrieval** — Hybrid: vector similarity + Postgres full-text search, each returning 20 candidates, fused via Reciprocal Rank Fusion (k=60), then the top 20 reranked by Voyage `rerank-2` down to the top 5.
3. **Agent** — Claude `claude-sonnet-4-6` runs a tool-use loop with 5 tools: `search_codebase`, `read_file`, `list_directory`, `search_github_issues`, `web_search`. Streams over SSE. Caches the system prompt + tool definitions to cut cost across a conversation.

## Results

On a 50-question hand-curated eval set for [`honojs/hono`](https://github.com/honojs/hono) (1,585 chunks):

**Retrieval layer** (`eval:retrieval`, k=10):

| Config                 | Recall@5 | Recall@10 | MRR   | Hit@5 |
|------------------------|----------|-----------|-------|-------|
| Full (hybrid + rerank) | 96.0%    | 98.0%     | 0.913 | 89.0% |
| Hybrid only            | 94.0%    | 96.0%     | 0.864 | 85.7% |
| Vector only            | 96.0%    | 96.0%     | 0.891 | 87.7% |
| FTS only               | 2.0%     | 2.0%      | 0.010 | 2.0%  |

**End-to-end** (production config, Claude agent, n=50):

| Recall@5 | MRR   | Faithful | Cite | p50    | $/query |
|----------|-------|----------|------|--------|---------|
| 92.0%    | 0.885 | 0.71     | 0.79 | 105.5s | $0.075  |

Every answer carries its own receipt — model, cost, latency, agent turns, and prompt-cache hit rate:

![Answer with per-response cost and cache footer](docs/images/hero-2.png)

An honest result worth noting: hybrid did **not** beat vector-only here — the dataset is semantic-heavy and Postgres FTS misfires on camelCase identifiers (2% recall), so rank fusion can only dilute a near-perfect vector ranking. Reranking earns its place on ranking quality (MRR 0.891→0.913), not recall. Where the system still struggles (deep multi-hop type-graph questions hitting the token budget) is documented in [`docs/findings.md`](docs/findings.md).

**Cross-repo: Python at scale ([`fastapi/fastapi`](https://github.com/fastapi/fastapi), 13,054 chunks).** A 56-question set run end-to-end through the **DeepSeek** agent (the provider-agnostic loop running an OpenAI-compatible model unchanged), n=56:

| Repo / model                    | Chunks | Recall@5 | Recall@10 | MRR   | Faithful | Cite | p50   | $/query |
|---------------------------------|--------|----------|-----------|-------|----------|------|-------|---------|
| hono / claude-sonnet (headline) | 1,585  | 92.0%    | —         | 0.885 | 0.71     | 0.79 | 105.5s| $0.075  |
| fastapi / deepseek-v4-flash     | 13,054 | 62.5%    | 75.0%     | 0.545 | 0.51     | 0.54 | 33.8s | $0.047  |

This is not apples-to-apples — two variables move at once: an 8× larger Python corpus **and** a cheaper, weaker agent model. The lower recall and faithfulness reflect both, not a Python-specific ceiling (retrieval recall here is agent-driven, extracted from the model's `search_codebase` calls). What it does demonstrate: Cortex ingests and answers over a large real-world Python codebase, and the agent loop swaps Anthropic for an OpenAI-compatible provider with no application-code change — at ~1.6× lower cost and ~3× lower latency per query. A same-model FastAPI run is future work.

## Stack

- **Frontend:** Next.js (App Router), Tailwind — Vercel
- **API:** Hono on Node.js — Railway
- **Worker:** BullMQ background processor — Railway
- **DB:** Postgres + pgvector — Neon
- **Cache/Queue:** Redis — Upstash
- **LLM:** Anthropic `claude-sonnet-4-6` with prompt caching
- **Embeddings:** Voyage `voyage-code-3` (1024d) + `rerank-2`
- **Auth:** Auth.js v5, GitHub OAuth
- **Streaming:** custom SSE + custom React hook (no AI SDK dependency)

## Architecture decisions

The non-obvious calls, each a short writeup in [`docs/adr/`](docs/adr/):

- [ADR-001](docs/adr/001-voyage-over-openai-embeddings.md): Voyage `voyage-code-3` over OpenAI embeddings
- [ADR-002](docs/adr/002-hybrid-retrieval-rrf.md): Hybrid retrieval via RRF, not weighted scores
- [ADR-003](docs/adr/003-ast-chunking.md): AST-aware chunking over recursive character splitting
- [ADR-004](docs/adr/004-hono-over-next-api.md): Hono on Node over Next.js API routes
- [ADR-005](docs/adr/005-custom-sse.md): Custom SSE + React hook over Vercel AI SDK
- [ADR-006](docs/adr/006-pgvector-over-dedicated.md): Postgres pgvector over a dedicated vector DB

## Quickstart (local development)

```bash
# Prereqs: Node 20+, pnpm, Docker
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

## Project status

Cortex is a portfolio project, not a venture. It's stable, the evals are reproducible, and it's deployed publicly. Not actively adding features, but happy to discuss the approach.

## Contact

Built by Victor Jose Thomas. Currently exploring senior / founding AI engineering roles. Reach me at [victorjthomas10@gmail.com](mailto:victorjthomas10@gmail.com).

## License

MIT
