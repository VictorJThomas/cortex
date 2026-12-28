# ADR-012: MCP over stdio with three read-only tools

**Status:** Accepted
**Date:** 2026-12-23

## Context

The first consumer of Cortex's context is a coding agent on the same computer
(Claude Code). The MCP revision of 2026-07-28 differs a lot from earlier ones,
and the TypeScript SDK changed its major version with it.

## Decision

A separate app, `apps/mcp`, speaks MCP over stdio with the TypeScript SDK v2
(`@modelcontextprotocol/server` 2.6). It has three tools (`get_context`,
`search`, `read_source`) and one prompt (`context`). No resources and no writes.

Before the tools were built, a one-tool server on SDK v2 answered a call from
Claude Code 2.1.357 on Windows 11, so the v1 SDK was not needed.

- **One source of truth.** The config is read again for every request, and a
  scope only comes from `resolveScope`. What the CLI and the server both do
  (open the database, match rows to the config, sync one project) lives in
  `packages/local`.
- **Stdout is the protocol.** Logs go to stderr, and `console.log` is pointed
  there too, because a library may print.
- **Freshness.** A sync starts with the server and when the last check is older
  than 60 seconds. A request waits at most 2 seconds for it, then answers from
  the current index and says so.
- **The config rules the index.** What the config no longer allows is not
  returned or sent, whatever state the sync is in.
- **No unasked spending.** The server's own sync embeds only chunks that have no
  vector at all. Embedding everything again for a new model is left to
  `cortex sync`, and answers say what search by meaning misses until then.
- **Size.** An answer holds at most 48,000 bytes. Claude Code saves a text
  result over 50,000 characters to a file, warns above 10,000 tokens and by
  default refuses one over 25,000
  ([Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)).

## Consequences

- No OAuth work and no open port. Other MCP clients that support stdio can use
  the same server.
- Zod 4 stays inside `apps/mcp`.
- Each client session runs its own server process. Sync locks keep two of them
  from indexing the same project at once.
- There is no file watcher: a change can take until the next check to show.
- A large pack is over Claude Code's warning threshold, so its transcript viewer
  shows a warning.

## Alternatives considered

- **Remote HTTP** — rejected: needs OAuth and hosting of private data.
- **One tool per feature** — rejected: more choices for the model to get wrong.
- **SDK v1** — kept as the fallback if v2 had failed the first test; it did not.
- **Structured output** — left out: it would send the content twice. The CLI has
  `--json`.
