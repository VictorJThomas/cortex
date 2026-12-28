# ADR-007: Context engine, not a memory system

**Status:** Accepted
**Date:** 2026-12-23

## Context

The starting brief asked for persistent memory, approval workflows and
contradiction detection. The agent harness that calls Cortex already keeps
approved rules, tasks and session notes.

## Decision

Cortex reads knowledge and never writes it. The harness stays the owner of
memory, and its files are ordinary sources. What Cortex writes is derived from
them: its index, and a log of the context packs it built (which chunks were
chosen and why, without their text).

## Consequences

- Nothing a model wrote can become a fact through Cortex.
- The MCP tools only read.
- The cost: Cortex has no memory feature of its own to show.

## Alternatives considered

- **Move memory into Cortex** — rejected: rebuilds something that works.
- **Two memories** — rejected: they will disagree.
