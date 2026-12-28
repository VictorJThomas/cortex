# Cortex: Retrieval & Generation Findings

All measurements come from the `eval_runs` / `eval_results` tables; replicable via
`pnpm cortex:eval eval:run <datasetId> <name> --mode <m> -k <n> --rerank-k <n>` and
`eval:retrieval`. Dataset: 50 examples for Hono — 5 hand-seeded + 45 LLM-generated,
all human-verified. Repo `03919ce1` (honojs/hono, 1585 chunks). Dataset `c6768b74`.

## How to read this doc

- **Recall@5** — how often retrieval put a golden chunk in the top 5 (did the answer
  reach the agent at all).
- **MRR** — when found, how highly ranked (the agent reads the top chunks more deeply,
  so rank matters even when recall is equal).
- **Faithful / Cite** — LLM-judge scores (0–1) for grounding and citation accuracy.
  Composite is a signal, not ground truth — the judge favors verbose answers.
- **$/q** — mean cost per query (agent tokens dominate; judge is cheap with rubric caching).

Naming: the Recall@k in this document is a hit rate (1 for a question when any expected
passage is found), and its Hit@5 is the share of expected passages found, which is recall.

`eval:retrieval` measures the retrieval layer in isolation (the ablation table below).
`eval:run` measures end-to-end answer quality; its agent always uses `mode:'full'`
inside `search_codebase`, so the retrieval-config comparison comes from `eval:retrieval`.

---

## Headline numbers — Hono dataset (n=50)

Retrieval ablation — `eval:retrieval`, k=10. Date: 2026-06-02.

| Config                  | Recall@5 | Recall@10 | MRR   | Hit@5 | File@5 |
|-------------------------|----------|-----------|-------|-------|--------|
| Full (hybrid + rerank)  | 96.0%    | 98.0%     | 0.913 | 89.0% | 98.0%  |
| Hybrid only             | 94.0%    | 96.0%     | 0.864 | 85.7% | 98.0%  |
| Vector only             | 96.0%    | 96.0%     | 0.891 | 87.7% | 98.0%  |
| FTS only                | 2.0%     | 2.0%      | 0.010 | 2.0%  | 2.0%   |

End-to-end answer quality — `eval:run`, baseline config (`--mode full -k 10 --rerank-k 5`), Hono:

| Run name (run ID)                              | Recall@5 | MRR   | Faithful | Relevant | Cite | p50      | p95      | $/q      |
|------------------------------------------------|----------|-------|----------|----------|------|----------|----------|----------|
| baseline-hybrid-rerank (`9e4a91bc`)            | 92.0%    | 0.885 | 0.71     | 0.86     | 0.79 | 105.5s   | 402.8s   | $0.0754  |
| └ same run, answered-only (n=43, see caveat)   | —        | —     | 0.83     | 1.00     | 0.92 | —        | —        | —        |

Total run cost: $3.77 over 50 examples.

> **Caveat — 7/50 zero-scored answers.** Seven deep multi-hop "type-graph" questions
> (e.g. *"What external utility types does the Hono types module import?"*, *"the difference
> between `BodyRespond` and `TextRespond`"*) returned no answer: the agent crossed the
> **cumulative** input-token budget (`maxInputTokens` = 200k in `loop.ts`, summed across
> all turns) mid-traversal and emitted the generic "maximum iterations" placeholder, which
> the judge correctly scored 0/0/0. This is a harness budget-config artifact, not the model
> failing to answer — see "Where the system still struggles." The headline row includes the
> zeros (honest aggregate); the answered-only row shows quality on the 43 that completed.

> Reminder: at n=50, treat sub-5-point recall@5 deltas as noise. The vector↔full↔hybrid
> recall@5 spread (94–96%) is within that noise band — do not over-read it.

End-to-end recall@5 (92.0%) sits below the isolated full-pipeline recall@5 (96.0%) because
`eval:run` measures retrieval against the *agent's own* search queries (reformulated from
the question), not the golden question verbatim. The ~4-point gap is the cost of query
reformulation, and it is small — the agent's rephrasings retrieve nearly as well as the
original question.

---

## Why hybrid (RRF) did NOT beat vector here — and that's the honest result

The textbook story is "hybrid > vector." **It does not hold on this dataset.** Hybrid
*lost* to vector on both recall@5 (94% vs 96%) and MRR (0.864 vs 0.891).

Cause: this dataset is **semantic-heavy by construction.** The 50 questions are natural-
language "how/why" questions; none are bare identifier lookups (`createMiddleware`,
`Depends`). FTS scored a catastrophic **2% recall@5** — Postgres FTS tokenizes Hono's
camelCase identifiers in ways that never line up with prose questions, so the lexical
channel contributes almost pure noise. When RRF fuses a near-perfect vector ranking with
a near-random FTS ranking, it can only *dilute* the good signal. Hence hybrid < vector.

The honest takeaway: hybrid's advantage shows up only when the query distribution contains
exact-identifier / symbol-lookup questions for FTS to win. Our dataset lacks them, so we
should not claim a hybrid win we didn't earn. A fairer future dataset would add an
"identifier lookup" question class to exercise the lexical channel.

## Why rerank (Voyage rerank-2) still earns its place

Rerank does **not** lift recall@5 here (96% either way — the right chunk was already in the
candidate set). Its win is **ranking quality**: it lifts MRR 0.891 → 0.913 and recall@10
96% → 98%, and it *rescues hybrid from the FTS dilution above* (hybrid 0.864 MRR → full
0.913). Higher MRR matters because the agent reads top-3 chunks far more deeply than the
bottom-2: a correct chunk ranked #1 instead of #3 means fewer agent iterations, lower
latency, lower cost. So rerank's value is "fewer wasted agent turns," not "finds more."

Given rerank is cheap relative to agent tokens ($/q is dominated by Sonnet), the MRR lift
justifies keeping it in the production `full` config.

## Where the system still struggles

**Deep multi-hop type-graph questions (the 7 zero-scored above).** The clearest failure
cluster is questions whose answer requires chasing a chain of TypeScript type definitions
across many files (`BodyRespond` vs `TextRespond`, the external utility-type imports,
`HonoRequest` param decoding). The agent fans out into many `read_file` calls, each
appending the file to context, and the **cumulative** input-token counter crosses the 200k
budget before it converges. It then bails with a generic placeholder. Two honest notes:
(1) the failure is a budget/latency ceiling, not a reasoning failure — these questions
*are* answerable with a larger budget, at higher cost and 6–7 min latency; (2) the placeholder
message ("maximum iterations") is misleading — `loop.ts` emits the same text for timeout,
abort, and token-budget breaks alike. Worth a distinct message per cause.

**Latency tail.** p95 is 403s — driven entirely by the same deep-traversal questions. p50
(106s) is the honest typical experience. The distribution is bimodal: shallow questions
finish in ~1–2 min, deep ones run to the budget wall.

**FTS-only is unusable standalone** on this codebase/query mix (2%). It is only useful as
a minority channel inside RRF, and only when the query set contains lexical lookups.

## Cost vs. quality tradeoff

Retrieval-layer cost (embeddings + rerank) is negligible next to the agent. The real cost
lever is the agent's token budget on deep questions. The recommended production config is
**`full` (hybrid + rerank)**: it ties vector on recall@5, wins on MRR/recall@10, and the
rerank cost is rounding error against Sonnet agent tokens ($0.0754/q mean, agent-dominated).
Hybrid-without-rerank is *not* recommended here — it strictly loses to both vector and full.

## Cross-repo: Python (FastAPI) + DeepSeek model swap

To sanity-check the pipeline beyond a single TypeScript repo, a 56-question set for
[`fastapi/fastapi`](https://github.com/fastapi/fastapi) (**13,054 chunks** — 8× hono's
corpus) was run end-to-end through the **DeepSeek** agent path (`deepseek-v4-flash` over
opencode zen's OpenAI-compatible endpoint, the provider-agnostic loop running unchanged).
Run `8350357b`, n=56, 0 failed:

| Run / model                            | Recall@5 | Recall@10 | MRR   | Faithful | Cite | p50    | p95    | $/query |
|----------------------------------------|----------|-----------|-------|----------|------|--------|--------|---------|
| hono / claude-sonnet (`9e4a91bc`)      | 92.0%    | —         | 0.885 | 0.71     | 0.79 | 105.5s | 402.8s | $0.0754 |
| fastapi / deepseek-v4-flash (`8350357b`)| 62.5%    | 75.0%     | 0.545 | 0.51     | 0.54 | 33.8s  | 82.9s  | $0.0468 |

**Read this carefully — it is not a clean comparison.** Two variables move at once: the
corpus is 8× larger *and* Python, **and** the agent model is a cheaper, weaker one. So the
recall/faithfulness drop cannot be attributed to "Python is harder" — retrieval recall here
is agent-driven (extracted from the model's `search_codebase` calls), and a weaker agent
issues weaker searches. The two honest takeaways that *do* hold:

1. **The pipeline is provider- and language-agnostic.** Ingestion (tree-sitter Python AST
   chunking), retrieval, the agent loop, and the judge all ran on a large real Python
   codebase with zero application-code change — only an env-level model swap.
2. **DeepSeek is the cost/latency lever, not the quality lever.** ~1.6× cheaper and ~3×
   faster per query (p50 33.8s vs 105.5s), at a real quality cost (faithfulness 0.51 vs
   0.71). Useful as the cheap/fast default; Claude remains the quality default.

A same-model FastAPI run (claude-sonnet on fastapi) would isolate the language/size variable
from the model variable; the earlier attempt crashed at 6/56 (mid-run credit/rate-limit) and
re-running it cleanly is future work.

---

## Reproducibility

Every run stamps `git_sha`. Baseline run `9e4a91bc` was executed across commits up to
`67f6e7d` (resilient runner) with the `computeCost` + budget fixes applied on top.

```bash
# Baseline: current production config (the headline e2e run)
pnpm cortex:eval eval:run c6768b74-8a41-4f99-a24d-0d7efa03c56e "baseline-hybrid-rerank" --mode full -k 10 --rerank-k 5
# Retrieval ablations (isolated layer, cheap — no agent/judge)
pnpm cortex:eval eval:retrieval c6768b74-8a41-4f99-a24d-0d7efa03c56e --mode full   -k 10
pnpm cortex:eval eval:retrieval c6768b74-8a41-4f99-a24d-0d7efa03c56e --mode hybrid -k 10
pnpm cortex:eval eval:retrieval c6768b74-8a41-4f99-a24d-0d7efa03c56e --mode vector -k 10
pnpm cortex:eval eval:retrieval c6768b74-8a41-4f99-a24d-0d7efa03c56e --mode fts    -k 10
```

Run detail: `/dashboard/evals/9e4a91bc-a3d5-4d9d-a9cd-64ffe1eaf744`.

**FastAPI / DeepSeek run (`8350357b`) caveat:** it is not reproducible from the current
commit as-is. The eval runner (`packages/evals/src/runner.ts`) calls `runAgent`, the
Anthropic-only loop, and `eval:run` hardcodes `agentModel: 'claude-sonnet-4-6'`. The
DeepSeek run was produced with a temporary routing change (dispatch to `streamAgentOpenAI`
when the model is an OpenAI-compatible id) plus `OPENCODE_API_KEY` / `OPENCODE_MODEL` set in
env; that routing was reverted afterward. The recorded results stand (run config stamps
`agentModel: deepseek-v4-flash`); re-running requires re-applying that dispatch.
