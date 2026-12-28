# ADR-008: One codebase, local and hosted modes

**Status:** Accepted
**Date:** 2026-12-23

## Context

Useful context includes uncommitted files, ignored notes and repositories
without a remote. A hosted service cannot see them. A portfolio project also
needs something a visitor can open.

## Decision

Shared packages with two modes. Local mode reads the folders named in
`~/.cortex/config.json`; what the CLI and the MCP server both do lives in
`packages/local`. Hosted mode clones public GitHub repositories. The databases
are separate. Extends [ADR-004](004-hono-over-next-api.md).

Embeddings are off for a local project until its config turns them on, so by
default no file text leaves the computer.

## Consequences

- Private code is not stored on a server.
- Two ways to start a sync (the worker, and the CLI or MCP server) must be
  tested.
- Local use needs Docker running.

## Alternatives considered

- **Hosted only** — rejected: misses the most valuable context.
- **Local only** — rejected: no demo.
