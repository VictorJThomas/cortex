# Week 8 Implementation Plan — Documentation, Demo & Launch

> **For the implementing agent.** This plan turns the Week 8 Notion brief into concrete, repo-accurate tasks. Week 8 ships **zero new application code** — every task is documentation, narrative, or launch artifact. The one hard rule from the brief: *resist building.* If a task tempts you to touch `apps/` or `packages/` source, stop — it's out of scope.
>
> **Critical:** The Notion brief's README template contains **fabricated placeholder eval numbers** (Recall@5 86%, MRR 0.72, $0.018/query, a fake 4-row faithful/cite/$ ablation, "comparable runs on fastapi"). **Do not copy them.** This plan supplies the **real numbers pulled from the Railway Postgres `eval_runs` table** — use those verbatim. The honest story is *better* than the fabricated one and is already written up in `docs/findings.md`.

---

## 0. Ground truth: what actually exists right now

Verified against the codebase and the Railway production DB on 2026-06-04.

**Already done (do not redo):**
- `docs/findings.md` — complete, DB-sourced, honest eval writeup. **This is the source of truth for all numbers.**
- `docs/OPERATIONS.md` — Week 7 ops doc.
- `docs/architecture.svg` — draft architecture diagram (needs export to PNG, possibly polish).
- `README.md` — **stale** (Week-1 era: wrong roadmap, no eval table, no screenshots, wrong quickstart). Full rewrite required.

**Missing (must create):**
- `LICENSE` — none exists. Add MIT.
- `docs/adr/` — directory does not exist. Create it + 6 ADRs + template.
- `docs/images/` — does not exist. Create it for screenshots + diagram PNG.

**Repo-accuracy corrections vs the Notion template (load-bearing — get these right):**

| Notion brief says | Reality in this repo | Action |
|---|---|---|
| Quickstart uses `pnpm dev` | **No `pnpm dev` script exists.** No turbo, no root workspace runner. Root scripts are only `test`, `cortex`, `cortex:eval`. | Quickstart must start web/api/worker in **separate terminals** (`pnpm --filter web dev`, `pnpm --filter @cortex/api dev`, `pnpm --filter @cortex/worker dev`). |
| `cp .env.example .env` | `.env` is an intentional tracked dev template; real secrets go in `.env.local` (gitignored). | Quickstart: `cp .env.example .env.local` and fill secrets there. |
| `db:migrate` | Exists: `pnpm --filter @cortex/db db:migrate` (drizzle-kit). ✅ | Keep. |
| ADR-002: "vector 40 + FTS 40 candidates, rerank top-20" | Actual (`packages/embeddings/src/retrieval.ts`): **20 candidates per strategy** (`topK=20`), RRF **k=60**, rerank the **top-20** fused, return **top-5** (`rerankTopK=5`). | Write ADR-002 with the real numbers. |
| ADR-005: "added a `text_delta_thinking` event later" | The `StreamEvent` union in `packages/agent/src/stream-events.ts` does **not** contain `text_delta_thinking`. | **Read `stream-events.ts` first** and describe the real event union. Do not invent the thinking event. |
| Model `sonnet-4-6` / "claude-sonnet-4-6" | Confirmed: `packages/agent/src/client.ts` → `DEFAULT_MODEL = 'claude-sonnet-4-6'`. ✅ | Keep. |
| 5 tools | Confirmed: `search_codebase`, `read_file`, `list_directory`, `search_github_issues`, `web_search`. ✅ | Keep. |
| Agent budget | `maxInputTokens` default **200k**, in `packages/agent/src/loop.ts` (cumulative across turns). This is the cause of the 7 zero-scored Hono questions — see findings.md. | Reference correctly if mentioned. |

> Note: a `loop-openai.ts` (DeepSeek/OpenAI-compatible sibling) exists in `packages/agent`. It's an experimental path; the **production agent is Claude** (`loop.ts`). Don't feature DeepSeek in README/ADRs.

---

## 1. THE REAL EVAL NUMBERS (use these everywhere)

Pulled from `eval_runs.summary` on Railway Postgres. **Decision (confirmed with Victor): Hono-only headline.** Only the Hono run is a clean, complete, production-config (Claude) run. The FastAPI Claude run failed (6/56 completed) and the FastAPI/reachly complete runs used `deepseek-v4-flash` (off-config experiments). README + findings lead with Hono; multi-repo is framed as future work.

### 1a. Headline e2e run — `9e4a91bc` (`baseline-hybrid-rerank`, Hono, claude-sonnet-4-6, n=50, 50/50 completed)

| Metric | Value |
|---|---|
| Recall@5 | **92.0%** |
| Recall@10 | 98.0% |
| MRR | **0.885** |
| Hit@5 | 82.0% |
| File-recall@5 | 94.0% |
| Faithfulness (judge) | **0.71** |
| Relevance (judge) | 0.86 |
| Citation accuracy (judge) | **0.79** |
| Composite (judge) | 0.787 |
| Latency p50 | 105.5s |
| Latency p95 | 402.8s |
| Cost / query | **$0.0754** |
| Total run cost | $3.77 (50 examples) |

(Answered-only, n=43 excluding the 7 budget-capped zeros: faithfulness 0.83, relevance 1.00, citation 0.92 — see the caveat in findings.md.)

### 1b. Retrieval ablation — `eval:retrieval`, Hono, k=10 (already in findings.md)

| Config | Recall@5 | Recall@10 | MRR | Hit@5 | File@5 |
|---|---|---|---|---|---|
| Full (hybrid + rerank) | 96.0% | 98.0% | 0.913 | 89.0% | 98.0% |
| Hybrid only | 94.0% | 96.0% | 0.864 | 85.7% | 98.0% |
| Vector only | 96.0% | 96.0% | 0.891 | 87.7% | 98.0% |
| FTS only | 2.0% | 2.0% | 0.010 | 2.0% | 2.0% |

**The honest story (already in findings.md — preserve it):** hybrid did **not** beat vector on this dataset because the question set is semantic-heavy and FTS scored a catastrophic 2% (Postgres FTS mis-tokenizes camelCase identifiers vs prose questions). Rerank earns its place on **ranking quality** (MRR 0.891→0.913, recall@10 96%→98%), not recall. This is a more credible result than the textbook "hybrid wins" claim — lean into it.

### 1c. Datasets that exist in the DB (for honest "multi-repo" framing)
- `hono-eval` — honojs/hono, 1585 chunks, 50 examples ← headline
- `fastapi-eval` — fastapi/fastapi, 13054 chunks, 56 examples (no clean Claude run)
- `reachly-eval` — VictorJThomas/reachly.monolith (private SaaS), 877 chunks, 42 examples
- Example difficulty mix across datasets: 82 easy / 56 medium / 10 hard

> README may say: *"The harness also has datasets for FastAPI and a private SaaS monolith; cross-repo comparison on the production Claude config is future work."* Honest and accurate. Do **not** present FastAPI/reachly numbers as headline results.

---

## Day-by-day tasks

### Day 1 — README rewrite + screenshots

**1.1 Rewrite `/README.md`.** Replace it entirely. Use the structure below (the Notion skeleton, corrected for this repo and with real numbers). A ready-to-adapt draft is in **Appendix A**. Requirements:
- Hook line + one-paragraph "what it is."
- Hero screenshot reference: `docs/images/hero.png`.
- Live demo + Loom links as placeholders (`{{DEMO_URL}}`, `{{LOOM_URL}}`) for Victor to fill.
- "Why this exists" → point at evals + `docs/findings.md`.
- "How it works" → 3 stages (ingestion / retrieval / agent), accurate to §0 corrections.
- **Results** → the Hono ablation table (§1b) + the e2e headline row (§1a). Link findings.md. Include the one-line honest note that hybrid≈vector on this semantic-heavy set.
- Stack list (verify each against `package.json`s before asserting versions).
- Architecture-decisions section → 6 ADR links (paths in §Day 2/3).
- **Quickstart** → corrected per §0 (separate terminals, `.env.local`, no `pnpm dev`).
- Project-status + Contact + License (MIT).
- Keep it readable in <5 min on mobile.

**1.2 Screenshots (Victor does the capture — see Manual Setup).** Agent creates `docs/images/` and wires the `![...](docs/images/...)` references in README so the slots are ready. Three slots: `hero.png` (chat mid-conversation, tool-call cards, citations, cost footer), `architecture.png` (Day 2), `evals.png` (eval dashboard run list).

**Commit:** `docs: rewrite README with real eval numbers and corrected quickstart`

### Day 2 — Architecture diagram + ADR template + ADR-001, ADR-002

**2.1 Architecture diagram.** Export `docs/architecture.svg` → `docs/images/architecture.png` at 2x. (Polish in Excalidraw is Victor's call — Manual Setup.) Embed in README. Must show: User → Next.js (Vercel) → Hono API (Railway); chat SSE path; ingestion path (URL → API → BullMQ → Worker → Postgres + Voyage); retrieval flow (search_codebase → pgvector + FTS → RRF k=60 → Voyage rerank-2 → top-5); external services labeled (Anthropic, Voyage, GitHub, Neon/Postgres, Upstash/Redis). ≤15 boxes, one direction, one accent color.

**2.2** Create `docs/adr/_template.md` (standard Context/Decision/Consequences/Alternatives format from the brief).

**2.3** Write `docs/adr/001-voyage-over-openai-embeddings.md` and `docs/adr/002-hybrid-retrieval-rrf.md`. Full text for both is in **Appendix B** — already corrected (ADR-002 uses real 20-candidate/k=60/top-20-rerank/top-5 numbers and the *honest* "hybrid didn't beat vector" result, linking findings.md). Set Date to the day you write them.

**Commit:** `docs: add architecture PNG and ADR-001/002`

### Day 3 — ADR 003–006

Write four more ADRs, same shape/tone, half a page each. Skeletons + key arguments in **Appendix C**:
- `003-ast-chunking.md` — AST-aware (web-tree-sitter WASM) over recursive char splitting.
- `004-hono-over-next-api.md` — Hono on Railway over Next.js API routes (driving reason: SSE on Vercel serverless time limits).
- `005-custom-sse.md` — custom SSE + React hook over Vercel AI SDK. **First read `packages/agent/src/stream-events.ts`** and describe the *actual* `StreamEvent` union; do not claim a `text_delta_thinking` event that isn't there.
- `006-pgvector-over-dedicated.md` — Postgres pgvector + HNSW over a dedicated vector DB.

Quality over quantity — six tight ADRs, not twelve. Don't write ADR-007 unless genuinely warranted.

**Commit:** `docs: add ADR-003 through ADR-006`

### Day 4 — Demo video (Victor) — Manual Setup
Agent's only repo task: once Victor supplies the Loom URL, replace `{{LOOM_URL}}` in README and verify the link renders. Everything else (script, recording, editing, upload) is manual.

### Day 5 — Interview narrative (private, NOT in repo) + portfolio
Out of repo scope. The narrative doc and CV/LinkedIn edits are Victor's. Agent does nothing here except, if asked, draft the narrative doc to a path **outside** the repo. Do not commit it.

### Day 6 — Launch artifacts + repo polish

**6.1** Add `/LICENSE` (MIT, copyright "Victor Jose Thomas", current year).
**6.2** Verify `.gitignore` covers `.env.local`, `node_modules`, `.next`, `dist` (it does — confirm).
**6.3 Secret scan (blocking, do not skip):**
```bash
git log -p | grep -iE "(api[_-]?key|secret|token|password)" | grep -ivE "AUTH_SECRET=|_ID=|example|placeholder|process\.env"
```
Manually review hits. If a real credential was ever committed (even in a since-deleted file), **flag it to Victor immediately — it must be rotated, not just deleted.** Also confirm no real `.env` (vs `.env.example`) with secrets is tracked: `git ls-files | grep -E "\.env"` should show only `.env.example`.
**6.4** LinkedIn post + Twitter thread drafts → use **real numbers** (recall@5 92% e2e / 96% retrieval, faithfulness 0.71, ~$0.075/query — NOT the Notion placeholders). Save drafts to a scratch location for Victor; not committed. The "dataset is the bottleneck" learning angle is genuine and good.
**6.5** Repo metadata (public, description, topics, pin) — Manual Setup.

**Commit:** `docs: add MIT license`

### Day 7 — Smoke test + ship (Victor) — Manual Setup
Production smoke test, README link-check from incognito, publish, applications. Agent task: a final pass confirming every relative link in README resolves to a file that exists (`docs/findings.md`, all 6 ADRs, all 3 images, LICENSE) and no `{{PLACEHOLDER}}` tokens remain except the ones Victor must fill (demo URL, Loom, contact). List any unresolved links.

---

## Manual Setup (Victor — the plan defers these to you)

| Day | Task |
|---|---|
| 1 | Capture 3 screenshots → `docs/images/{hero,architecture,evals}.png`, compress via TinyPNG (<200KB each). |
| 2 | Decide diagram polish (use SVG as-is vs Excalidraw redraw); provide final PNG if redrawing. |
| 4 | Write/record/edit the 90s demo video; upload to Loom; give the agent the URL. Optional 15-30s silent loop for socials. |
| 5 | Write private interview-narrative doc; update 4 CV variants + LinkedIn (Featured + headline). |
| 6 | Make GitHub repo public; set description; add topics (`rag ai claude pgvector typescript hono nextjs embeddings voyage-ai agent`); pin to profile. **Rotate any leaked credential the secret scan finds.** |
| 7 | Fresh-account production smoke test (sign-in, ingest Hono, ask 3 questions, check streaming/citations/cost/daily-cap, eval dashboard, history persistence). Publish LinkedIn + Twitter (schedule Tue AM ET). Submit 5 tailored applications citing Cortex. |
| — | **Heads-up:** the Railway `api` service is currently **crashed** (last deploy CRASHED ~2026-06-04 21:00 UTC). Fix/redeploy before the Day 7 smoke test or the live demo will be down. Check `mcp__railway` logs. |
| — | Fill README placeholders: `{{DEMO_URL}}`, `{{LOOM_URL}}`, contact email/LinkedIn/GitHub handles. |

---

## Appendices

Appendices A–C contain ready-to-use file contents. The implementing agent should paste them in, then (A) swap placeholders, (B/C) set the Date field and adapt prose to its own voice where noted. All numbers are pre-verified against the DB and source — do not change them.

### Appendix A — README draft (real numbers baked in)

> Paste as `/README.md`. Replace `{{...}}` tokens. Verify stack versions against package.json before publishing.

```markdown
# Cortex

> Ask any GitHub repository a question. Get answers with citations.

![Cortex — chat with citation links](docs/images/hero.png)

Cortex is a developer documentation assistant. Paste a GitHub URL, wait for indexing, then ask conversational questions about the codebase — how a feature works, where a symbol is defined, what changed in recent issues. Cortex retrieves relevant chunks with hybrid search + reranking, runs a multi-step agent that can read files and search issues, and returns answers with file-and-line citations that link back to GitHub.

**Live demo:** {{DEMO_URL}} · **90s walkthrough:** {{LOOM_URL}}

## Why this exists

Most "chat with your code" projects stop at "I wired up RAG and it kind of works." Cortex is the version with evals: a hand-curated question set, scored on retrieval recall, MRR, answer faithfulness, and citation accuracy, with every architectural choice backed by a measured delta. Full methodology and the honest failure analysis live in [`docs/findings.md`](docs/findings.md).

## How it works

![Architecture](docs/images/architecture.png)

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

An honest result worth noting: hybrid did **not** beat vector-only here — the dataset is semantic-heavy and Postgres FTS misfires on camelCase identifiers (2% recall), so rank fusion can only dilute a near-perfect vector ranking. Reranking earns its place on ranking quality (MRR 0.891→0.913), not recall. Where the system still struggles (deep multi-hop type-graph questions hitting the token budget) is documented in [`docs/findings.md`](docs/findings.md). The harness also has datasets for FastAPI and a private SaaS monolith; cross-repo comparison on the production config is future work.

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

Built by Victor Jose Thomas. Currently exploring senior / founding AI engineering roles. {{CONTACT}}

## License

MIT
```

### Appendix B — ADR-001 & ADR-002 (full text)

`docs/adr/001-voyage-over-openai-embeddings.md` — use the Notion brief's ADR-001 text verbatim (it's accurate: `voyage-code-3` @ 1024d over OpenAI `text-embedding-3-large` @ 3072d; smaller index, code-tuned, ~40-60ms vector search). Set the Date.

`docs/adr/002-hybrid-retrieval-rrf.md` — write it with the **corrected** decision and the **honest** result:

```markdown
# ADR-002: Hybrid retrieval via Reciprocal Rank Fusion

**Status:** Accepted
**Date:** 2026-XX-XX

## Context

Pure vector retrieval handles semantic questions ("how does X work") but loses
on exact-identifier lookups ("where is `createMiddleware` defined"). Pure
full-text search is the opposite. The combinations on the table: weighted score
sum (after normalization), rank fusion (RRF), or a learned hybrid (SPLADE).

## Decision

RRF with k=60, fusing vector search and Postgres FTS (20 candidates each), then
reranking the top-20 fused results with Voyage `rerank-2` down to the top-5.

RRF avoids the normalization problem: cosine similarities cluster around 0.6-0.9
while BM25 scores are unbounded and length-dependent. Combining them by weighted
score means tuning two incompatible scales; RRF fuses by rank, which is unit-free
and has a single knob (k).

## Consequences

- Both vector and FTS run in the same Postgres — one database, one query path.
- **Honest measured result (see [findings.md](../findings.md)):** on the Hono
  dataset, hybrid did *not* beat vector (recall@5 94% vs 96%, MRR 0.864 vs 0.891).
  The dataset is semantic-heavy and FTS scored 2% recall@5 — Postgres FTS
  tokenizes camelCase identifiers in ways that don't match prose questions — so
  fusing a near-random lexical ranking only dilutes a strong vector ranking.
  Hybrid's advantage requires identifier/symbol-lookup questions, which this
  dataset lacks. The architecture is right; the dataset doesn't exercise it.
- Reranking earns its place on ranking quality, not recall: MRR 0.891→0.913,
  recall@10 96%→98%. Higher MRR means the agent reads the right chunk sooner →
  fewer iterations, lower latency and cost.

## Alternatives considered

- **Weighted score combination** — fragile; two scales to tune per repo.
- **SPLADE / learned hybrid** — higher ceiling, needs training or a hosted
  endpoint; not justified for a portfolio project.
- **Vector-only** — competitive here, but loses the lexical channel that a
  more identifier-heavy query distribution would need.
```

### Appendix C — ADR-003–006 skeletons

Use the Notion brief's prose for 003, 004, 006 (accurate). For each: Context / Decision / Consequences / Alternatives, half a page, set Date.

- **003 (AST chunking):** web-tree-sitter WASM for TS/JS/Python, markdown by heading; each chunk = a syntactic unit with symbol name/kind as searchable metadata; alternatives recursive-char (bad code recall), LangChain code splitter (shallow), heading-only (code has no headings).
- **004 (Hono over Next API):** driving reason = SSE on Vercel serverless time limits vs a long-lived Node process on Railway for 30-60s agent streams; secondary = separation, co-located BullMQ worker; cost = two deploys, CORS. (Note: web→API goes through a same-origin proxy `/api/proxy` per Week 7 — mention if relevant.)
- **005 (custom SSE):** **read `packages/agent/src/stream-events.ts` first.** Describe the real `StreamEvent` union (text_delta, tool events, done w/ usage+latency+model, error) and why a typed union shared by chat UI and trace viewer beat fighting the Vercel AI SDK's primitives for tool-call rendering. Do not claim a `text_delta_thinking` event — it isn't in the union.
- **006 (pgvector over dedicated):** sub-100ms HNSW at this scale; hybrid needs vector+FTS in one store (no sync/drift); Neon scales to zero (cheap); migrate only at ~10M+ chunks/workspace. Alternatives Pinecone/Qdrant/Weaviate rejected on cost + second vendor for no measured benefit.

---

## Definition of done (agent-controllable subset)

- [ ] `README.md` rewritten, real numbers, corrected quickstart, all links resolve, only intended `{{placeholders}}` remain.
- [ ] `docs/images/` exists with README references wired (PNGs supplied by Victor).
- [ ] `docs/architecture.png` embedded.
- [ ] `docs/adr/_template.md` + ADR-001…006 written, dated, accurate to source.
- [ ] `LICENSE` (MIT) added.
- [ ] Secret scan run; results reported; no tracked real-secret `.env`.
- [ ] Final link-check pass reported.
- [ ] Each step committed with a clean message; **no `apps/` or `packages/` source changed.**
```
