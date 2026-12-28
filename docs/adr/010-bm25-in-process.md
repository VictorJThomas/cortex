# ADR-010: BM25 in process replaces Postgres full-text search

**Status:** Accepted
**Date:** 2026-12-23

## Context

`websearch_to_tsquery` needs every word of a query to match, so most
natural-language questions match nothing. On 48 documentation questions it
returned no result for 42. BM25 over the same chunks put the right passage in the
top 5 for 46, against 30 for the best Postgres variant.

## Decision

A small BM25 implementation in TypeScript (`packages/embeddings/src/bm25.ts`).
It is the keyword channel of hybrid search and replaces that part of
[ADR-002](002-hybrid-retrieval-rrf.md).

- One index per source, built from its chunks and cached in memory, up to 256 MB
  in total. An index is rebuilt when the number of chunks or the newest creation
  time of one changes.
- Word statistics are computed over every source searched, so scores compare
  across sources.
- Identifiers are also split into their parts, and words are lightly stemmed.
  Symbol names weigh more than the text.
- Postgres full-text search remains only as the `fts` baseline of the evals.

## Consequences

- No extension, so any Postgres host works.
- The ranking code and its tests are ours.
- Memory grows with the corpus, and the first search after a change waits for
  the index to be built.
- The measurement above covers documentation questions written by a model from
  the passages. It says nothing about questions on code.

**Revisit when** a scope exceeds 100,000 chunks.

## Alternatives considered

- **Full-text search with OR** — clearly weaker.
- **`pg_textsearch`** — the natural next step, but needs PostgreSQL 17.
- **ParadeDB** — AGPL.
- **Elasticsearch** — far too large for this size.
