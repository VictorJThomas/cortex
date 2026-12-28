# ADR-015: Value is proven against plain file search

**Status:** Accepted
**Date:** 2026-12-23

## Context

Coding agents already search files well. Better retrieval metrics alone do not
show that Cortex is useful.

## Decision

Compare the same agent with and without Cortex on real questions, written before
any Cortex result was seen, with the pass rule written down before the run
([roadmap](../context-platform/03-product-roadmap.md) section 4). Failing stops
the project's expansion.

`cortex bench agent` runs it ([local use](../local-use.md)): files only, files
plus Cortex with keyword search, and files plus Cortex as configured, in a
shuffled order, with the same cost cap and turn limit for every run. A run that
reaches either limit counts as no answer. Answers are graded without their
condition.

## Consequences

- The result may be negative, and is published either way.
- The 18 holdout questions give a go or no-go signal, not a statistical proof.
- The benchmark shows nothing until it has been run; this record holds no result.

## Alternatives considered

- **Retrieval metrics only** — they measure the engine, not the benefit.
- **Public benchmarks** — they do not contain reuse across one's own projects.
