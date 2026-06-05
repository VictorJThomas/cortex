# ADR-003: AST-aware chunking over recursive character splitting

**Status:** Accepted
**Date:** 2026-06-04

## Context

Recursive character splitters (LangChain's default) cut at arbitrary character
boundaries. For code this means cutting a function in half: the signature lands
in one chunk and the body in another, so retrieval surfaces a fragment that's
missing the context it needs. Chunk boundaries that ignore syntax destroy
retrieval quality on code.

## Decision

AST-aware chunking via `web-tree-sitter` (WASM) for TypeScript / JavaScript /
Python; markdown chunked by heading hierarchy. Each chunk corresponds to a
syntactic unit — function, class, method, or markdown section — with the symbol
name and kind stored as searchable metadata that the FTS `tsvector` weights
heavily.

## Consequences

- Cleaner retrieval: a search for `createMiddleware` returns the function as one
  coherent chunk, with the symbol name boosted in the lexical channel.
- Symbol metadata gives the agent and the citation UI a stable unit to point at
  (a named function, not "lines 240–263 of a 900-line file").
- Adds a tree-sitter dependency and a per-language parser. We only pay this for
  languages we explicitly support; everything else falls back to heading / size
  based chunking.

## Alternatives considered

- **Recursive character splitter** — rejected: poor code recall, splits
  syntactic units.
- **LangChain language-aware code splitter** — rejected: limited language
  coverage and shallower AST awareness than parsing the tree directly.
- **Heading-based chunking for everything** — rejected: code files have no
  headings; only works for prose/markdown.
