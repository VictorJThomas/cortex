# ADR-004: Hono on Node over Next.js API routes

**Status:** Accepted
**Date:** 2026-06-04

## Context

The Next.js front-end could expose the backend directly via API routes. The
alternative is a separate Hono server deployed independently. The deciding
workload is server-sent events: the agent loop streams for 30–60 seconds (longer
on deep questions).

## Decision

Hono on Node, deployed to Railway, separate from the Next.js front-end on Vercel.
The web app talks to it through a same-origin proxy (`/api/proxy`), so the
browser never calls the API cross-origin.

The driving reason is SSE. Vercel's serverless runtime has execution limits
(default ~10s, minutes at most on paid tiers) and ambiguous behavior around
long-lived connections — exactly the workload those limits exist to kill.
A long-lived Node process on Railway gives predictable streaming where
connections aren't dropped mid-flight.

## Consequences

- Streams behave predictably; no cold-start or timeout surprises mid-answer.
- Cleaner separation of concerns: the API is testable in isolation and the
  BullMQ ingestion worker co-locates naturally with it.
- Cost: two deployments instead of one, plus the proxy hop and its config.

## Alternatives considered

- **Next.js API routes on Vercel** — rejected: SSE on serverless is risky given
  the execution limits.
- **Self-hosted Next.js (long-lived)** — rejected: more ops for less
  architectural clarity than a dedicated API.
- **Cloudflare Workers** — rejected: less mature for long-running streams at the
  time of the decision.
