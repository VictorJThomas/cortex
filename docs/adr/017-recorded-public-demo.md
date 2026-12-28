# ADR-017: Recorded public demo without sign-in

**Status:** Accepted
**Date:** 2026-12-23

## Context

A new visitor must sign in, add a repository and wait for indexing before seeing
an answer. Answers are slow too: the README reports a median of 105.5 s for the
Hono run. The goal is to explain Cortex within a minute.

## Decision

The home page shows recorded answers about a public repository, generated at build
time from exported runs. It makes no API, database or session call. Each page
shows the original date, model, cost and time. Sign-in is needed only to ask new
questions.

Until recordings are committed (`apps/web/src/demo/`), the home page shows
sign-in.

## Consequences

- The demo works when the API is down and costs nothing per visit.
- Recordings age. They must be exported again when the trace format or the
  retrieval pipeline changes.
- Exports may contain only public repository content, with its license notice.

## Alternatives considered

- **Live questions without sign-in** — rejected: slow, open to abuse, and every
  visit costs money.
- **Sign-in required** — rejected: most visitors would leave before seeing an
  answer.
