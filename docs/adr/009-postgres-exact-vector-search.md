# ADR-009: Postgres everywhere, exact vector search

**Status:** Accepted
**Date:** 2026-12-23

## Context

The corpus measured for local use is about 5,800 chunks. An HNSW index with a
filter can return too few results, because it filters after the index scan.

## Decision

Keep Postgres and pgvector in both modes. A search first selects the chunks of
the permitted sources and then orders them by exact distance. Extends
[ADR-006](006-pgvector-over-dedicated.md): the HNSW index in
`packages/db/migrations/manual_indexes.sql` is not used by this search.

## Consequences

- Exact vector recall and no index tuning.
- Query time grows with the number of chunks in scope.
- Local mode fails without Docker, with a clear message.

**Revisit when** exact search exceeds 200 ms at p95.

## Alternatives considered

- **An embedded local store** — would remove Docker, but adds a second storage
  path. Reconsider if Docker being off interrupts use.
- **A vector database** — rejected: another system with no measured benefit.
