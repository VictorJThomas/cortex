# ADR-005: Custom SSE and a custom React hook over the Vercel AI SDK

**Status:** Accepted
**Date:** 2026-06-04

## Context

Vercel's AI SDK ships `useChat()` and a Hono adapter and would have delivered a
chat UI faster. But Cortex streams more than text deltas: it emits turn
boundaries, tool-call start/end events with structured per-tool summaries, usage
metadata, and errors. The question is whether to map those onto the AI SDK's UI
primitives or own the stream protocol directly.

## Decision

A custom implementation: a typed `StreamEvent` discriminated union on the server,
serialized over SSE, consumed by a hand-written React hook. The union
(`packages/agent/src/stream-events.ts`) is:

- `turn_start` — agent iteration boundary
- `text_delta` — streamed answer text
- `tool_call_start` — `{ toolUseId, toolName, input }`
- `tool_call_end` — `{ toolUseId, toolName, summary, isError, latencyMs }`,
  where `summary` is a typed `ToolSummary` (search / read_file / list_directory /
  github_issues / web_search / generic)
- `done` — `{ usage, latencyMs?, model?, conversationId }`
- `error` — `{ message }`

## Consequences

- The frontend pattern-matches on one typed union, so the chat UI and the trace
  viewer share a single source of truth for what the agent did.
- Structured `tool_call_end` summaries let the UI render meaningful tool cards
  (files touched, line ranges, result counts) instead of raw tool payloads —
  the thing that would have meant fighting the AI SDK's abstraction.
- `done` carries `AgentUsage` (input/output/cache tokens, iterations), which
  feeds the per-conversation cost footer directly.
- Cost: we own reconnection, backpressure, and abort handling, and there's no
  framework to lean on for them.

## Alternatives considered

- **Vercel AI SDK (`useChat`)** — rejected: rendering structured tool-call
  events would require working around its primitives, defeating the point of
  adopting it.
