# ADR-006: Postgres `pgvector` over a dedicated vector database

**Status:** Accepted
**Date:** 2026-06-04

## Context

The standard recommendation for vector search at scale is a dedicated vector DB
(Pinecone, Weaviate, Qdrant). Postgres `pgvector` is the alternative. Cortex
needs both vector and full-text search over the same chunks.

## Decision

Postgres + `pgvector` with an HNSW index.

Three reasons. **Scale:** at the volume Cortex operates — single-digit millions
of chunks across all workspaces in the worst case — pgvector with HNSW
comfortably handles sub-100ms vector search. **Hybrid:** retrieval needs both
vector and FTS; running both in one Postgres means a single query path and a
single transactional boundary, with no second store to sync. **Cost:** Neon
scales to near-zero in dev; a dedicated vector DB is another vendor and another
bill.

## Consequences

- Simpler architecture, cheaper, one source of truth for chunks-and-their-
  embeddings — no risk of drift between two stores.
- The chunks table dominates storage (embeddings + HNSW index), but that's
  inherent to the corpus, not the engine choice.
- Would need to revisit at ~10M+ chunks per workspace — a long way off.

## Alternatives considered

- **Pinecone** — rejected: cost + second vendor.
- **Qdrant** — rejected: more infra to manage for no measured benefit at this
  scale.
- **Self-hosted Weaviate** — rejected: same operational burden, no payoff here.
