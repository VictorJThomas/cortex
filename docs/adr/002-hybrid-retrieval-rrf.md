# ADR-002: Hybrid retrieval via Reciprocal Rank Fusion

**Status:** Accepted. Amended by [ADR-010](010-bm25-in-process.md): BM25 replaced
Postgres full-text search as the keyword channel. The text and figures below
describe the earlier setup.
**Date:** 2026-06-04

## Context

Pure vector retrieval handles semantic questions ("how does X work") but loses
on exact-identifier lookups ("where is `createMiddleware` defined"). Pure
full-text search is the opposite. The combinations on the table: weighted score
sum (after normalization), rank fusion (RRF), or a learned hybrid (SPLADE).

## Decision

RRF with k=60, fusing vector search and Postgres FTS (20 candidates each), then
reranking the top-20 fused results with Voyage `rerank-2` down to the top-5.

RRF avoids the normalization problem: cosine similarities cluster around 0.6–0.9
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
  Hybrid's advantage requires identifier / symbol-lookup questions, which this
  dataset lacks. The architecture is right; the dataset doesn't exercise it.
- Reranking earns its place on ranking quality, not recall: MRR 0.891→0.913,
  recall@10 96%→98%. Higher MRR means the agent reads the right chunk sooner →
  fewer iterations, lower latency and cost.

## Alternatives considered

- **Weighted score combination** — fragile; two scales to tune per repo.
- **SPLADE / learned hybrid** — higher ceiling, needs training or a hosted
  endpoint; not justified for a portfolio project.
- **Vector-only** — competitive here, but drops the lexical channel that a more
  identifier-heavy query distribution would need.
