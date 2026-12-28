# ADR-013: Authorization through a required scope

**Status:** Accepted
**Date:** 2026-12-23

## Context

The web API, the CLI and the MCP server read the same content. The rule for who
may read it belongs in one place that no interface can skip.

## Decision

The functions that search, list or read indexed content take a `Scope` that only
`resolveScope()` can make: the type stops a copy at compile time, and
`assertScope` at run time. In hosted mode a scope requires membership of the
workspace; in local mode the configured projects are the allowlist. Asking for
any source outside the workspace gives nothing. The source filter is part of
every query that selects candidates, never applied to results.

Routes that read only records about a repository (its status, conversations,
eval runs) check membership in their own query.

## Consequences

- Forgetting authorization on a content read is a type error.
- Raw SQL can still bypass a scope, so tests call every API route as a
  non-member, and a new route without an entry in that list fails.
- Row-level security is not used.

## Alternatives considered

- **Filtering after retrieval** — leaks through counts and rankings, and returns
  too few results.
- **Row-level security** — table owners bypass it by default, so it needs a
  second database role, for a single user today.
