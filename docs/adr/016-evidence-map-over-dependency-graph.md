# ADR-016: Evidence map over a dependency graph

**Status:** Accepted
**Date:** 2026-12-23

## Context

The web UI should show visitors why Cortex picked its evidence. Code tools often
do this with a graph of imports and calls. Cortex stores files, symbols and line
ranges, but no import or call edges. Its traces already record which chunks each
search returned.

## Decision

Show an evidence map: folder, file and symbol, limited to what was found, read or
cited for one answer. The layout is fixed and needs no graph library. Lines mean
"contains", and the legend says so.

## Consequences

- No new extraction, table or dependency.
- The same answer always gives the same picture, and it works by keyboard.
- It does not show how files depend on each other, and it is less striking than a
  full graph.

## Alternatives considered

- **Dependency graph** — deferred: needs import extraction and a new table. The
  roadmap allows it only if real questions fail for lack of links.
- **Force-directed layout** — rejected: positions change between runs, and labels
  overlap on large repositories.
