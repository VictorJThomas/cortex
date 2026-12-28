# ADR-011: Deterministic context assembly

**Status:** Accepted
**Date:** 2026-12-23

## Context

Turning search results into a context pack can be done by rules, by a model, or
by both.

## Decision

Rules only (`packages/context/src/assemble.ts`): drop what is below a relevance
floor, merge overlapping ranges, drop copies, limit items per file and per
project, fill a token budget, and give the reason for each item and each
exclusion. A strategy is a settings object.

- A project is held to 40% of the budget only when two or more projects have
  results and the caller named none.
- At most 10 items that did not fit are listed as pointers; the rest are counted.
- The relevance floors are provisional: the retrieval benchmark is meant to
  choose them from development questions.

## Consequences

- Fast, cheap and testable, and the reasons are true by construction.
- Cortex does not notice on its own that a question needs a second search. The
  calling agent can search again.

## Alternatives considered

- **An agent inside Cortex** — slower, costs more, and repeats what the caller
  already does.
- **Compression by a model** — can distort sources. Pointers to the full text are
  safer.
