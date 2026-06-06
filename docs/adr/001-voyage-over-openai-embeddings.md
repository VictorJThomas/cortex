# ADR-001: Voyage AI `voyage-code-3` over OpenAI `text-embedding-3-large`

**Status:** Accepted
**Date:** 2026-06-04

## Context

Cortex needs an embedding model for chunks of source code. The default choice
in most RAG tutorials is OpenAI's `text-embedding-3-large` (3072d). The
competitive option is Voyage AI's `voyage-code-3` (1024d default), trained
specifically for code.

Selection criteria, in priority order: retrieval quality on code-heavy
questions, output dimensionality (affects Postgres storage and HNSW index size),
and cost.

## Decision

Use Voyage `voyage-code-3` at 1024 output dimensions.

`voyage-code-3` is purpose-built for code retrieval and consistently outperforms
general-purpose embedders on code Q&A. The 1024d output also keeps Postgres
`pgvector` storage and the HNSW index roughly 3x smaller than 3072d embeddings,
with a measurable speed improvement on index scan.

## Consequences

- Smaller embedding column → faster index scan; vector search runs in the tens
  of milliseconds on the indexed Hono corpus (1,585 chunks).
- Lower per-token embedding cost than `text-embedding-3-large`.
- Voyage also provides the reranker (`rerank-2`) we use downstream, so a single
  vendor covers both embedding and reranking.
- Adds a second AI vendor alongside Anthropic (generation). Acceptable; both
  have comparable uptime and Voyage's reranker is best-in-class for code.

## Alternatives considered

- **OpenAI `text-embedding-3-large`** — familiar, but generalist; 3x storage.
- **OpenAI `text-embedding-3-small`** — cheaper but consistently weaker on code.
- **Self-hosted (bge / jina code embeddings)** — competitive on cost but adds a
  GPU host + batching server, inconsistent with a portfolio project's complexity
  budget.
