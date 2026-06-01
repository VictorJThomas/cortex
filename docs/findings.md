# Cortex: Retrieval & Generation Findings

> **Status: TEMPLATE.** Numbers below are placeholders. Replace every `TODO`/
> bracketed value with figures pulled from real `eval_runs.summary` rows after the
> Day 5 experiments. Reference the actual run IDs so every claim is replicable via
> `pnpm cortex:eval eval:run`.

All measurements come from the `eval_runs` table; replicable via
`pnpm cortex:eval eval:run <datasetId> <name> --mode <m> -k <n> --rerank-k <n>`.
Dataset: ~50 examples per repo (Hono, FastAPI), human-curated + LLM-generated + verified.

## How to read this doc

- **Recall@5** — how often retrieval put a golden chunk in the top 5 (did the answer
  reach the agent at all).
- **MRR** — when found, how highly ranked (the agent reads the top chunks more deeply,
  so rank matters even when recall is equal).
- **Faithful / Cite** — LLM-judge scores (0–1) for grounding and citation accuracy.
  Composite is a signal, not ground truth — the judge favors verbose answers.
- **$/q** — mean cost per query (agent tokens dominate; judge is cheap with rubric caching).

`eval:retrieval` measures the retrieval layer in isolation (the ablation table below).
`eval:run` measures end-to-end answer quality; its agent always uses `mode:'full'`
inside `search_codebase`, so the retrieval-config comparison comes from `eval:retrieval`.

---

## Headline numbers — Hono dataset (n=TODO)

Source runs: `eval:retrieval` per mode. Date: TODO.

| Config                  | Recall@5 | Recall@10 | MRR  | Hit@5 | File@5 |
|-------------------------|----------|-----------|------|-------|--------|
| Full (hybrid + rerank)  | TODO%    | TODO%     | TODO | TODO% | TODO%  |
| Hybrid only             | TODO%    | TODO%     | TODO | TODO% | TODO%  |
| Vector only             | TODO%    | TODO%     | TODO | TODO% | TODO%  |
| FTS only                | TODO%    | TODO%     | TODO | TODO% | TODO%  |

End-to-end answer quality — `eval:run` (baseline config), Hono:

| Run name (run ID)              | Recall@5 | MRR  | Faithful | Relevant | Cite | p50    | p95    | $/q     |
|--------------------------------|----------|------|----------|----------|------|--------|--------|---------|
| baseline-hybrid-rerank (TODO)  | TODO%    | TODO | TODO     | TODO     | TODO | TODOms | TODOms | $TODO   |

> Reminder: at n=50, treat sub-5-point recall@5 deltas as noise. For borderline
> differences, re-run the same config twice and compare intra-config variance before
> declaring a winner.

---

## Why hybrid (RRF) over vector-only

Vector-only lost ~TODO points of recall@5 vs. the full pipeline. The pattern in the
misses was consistent: queries containing exact identifiers (e.g. `createMiddleware`,
`Depends`) returned semantically-similar-but-wrong chunks first. RRF lets FTS rescue
these exact-match cases without sacrificing vector recall on semantic queries.

[Pull 2–3 concrete miss examples from the vector-only run-detail page and contrast
with where hybrid recovered them.]

## Why rerank (Voyage rerank-2) earns its ~$TODO/q

Adding rerank lifted recall@5 by ~TODO points and MRR by ~TODO. The MRR gain matters
most: the agent reads the top-3 chunks far more deeply than the bottom-2, so a higher
MRR means correct answers ranked higher = fewer wasted agent iterations.

[If rerank does NOT win on every metric, say so — honesty beats narrative. Note the
cost delta and whether the quality lift justifies it.]

## Where the system still struggles

[Open the run-detail page, read the misses (recall@5 = 0), write 3 honest paragraphs.
Look for clusters: cross-file synthesis questions, sparse/undocumented areas, questions
whose answer lives in a chunk under the `length(content) > 200` generation floor, etc.]

## Cost vs. quality tradeoff

| Config                  | Composite quality | $/q   |
|-------------------------|-------------------|-------|
| Full (hybrid + rerank)  | TODO              | $TODO |
| Hybrid only             | TODO              | $TODO |
| Vector only             | TODO              | $TODO |
| FTS only                | TODO              | $TODO |

[One paragraph: is the marginal quality worth the marginal cost at your scale? State
the recommended production config and why.]

---

## Reproducibility

Every run stamps `git_sha`. Commit before running so the SHA matches the evaluated tree
(`gitSha` reports the last commit even with a dirty working tree).

```bash
# Baseline: current production config
pnpm cortex:eval eval:run <hono-ds-id> "baseline-hybrid-rerank" --mode full -k 10 --rerank-k 5
# Ablations
pnpm cortex:eval eval:run <hono-ds-id> "no-rerank"   --mode hybrid -k 5
pnpm cortex:eval eval:run <hono-ds-id> "vector-only" --mode vector -k 5
pnpm cortex:eval eval:run <hono-ds-id> "fts-only"    --mode fts    -k 5
pnpm cortex:eval eval:run <hono-ds-id> "wider-k20-rerank-5" --mode full -k 20 --rerank-k 5
```

Run IDs: [paste from output; link to `/dashboard/evals/<id>`].
