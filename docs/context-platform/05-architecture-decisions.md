# 05. Proposed architecture decisions

Date: 2026-12-23. **Approved**: each is a file in [`docs/adr/`](../adr/), which holds the version that applies, with what was built differently. This page keeps the texts as proposed. Existing ADRs 001 to 006 stay as history.

| ADR | Decision | Effect on existing ADRs |
|---|---|---|
| 007 | Context engine, not a memory system | New |
| 008 | One codebase, local and hosted modes | Extends 004 |
| 009 | Postgres everywhere, exact vector search | Extends 006 |
| 010 | BM25 in process replaces Postgres FTS | Replaces the keyword part of 002 |
| 011 | Deterministic context assembly | New |
| 012 | MCP over stdio with three read-only tools | New |
| 013 | Authorization through a required scope | New |
| 014 | Newer Voyage models, opt-in per project | Updates the model in 001 |
| 015 | Value is proven against plain file search | New |

---

## ADR-007: Context engine, not a memory system

**Context.** The brief includes persistent memory, approval workflows and contradiction detection. The author's agent harness already has approved rules, tasks and session notes.

**Decision.** Cortex reads knowledge and never writes it. The harness stays the owner of memory; its files are ordinary sources.

**Consequences.** The riskiest part of the brief disappears, and nothing an LLM wrote can become a fact through Cortex. The cost: Cortex has no memory feature of its own to show.

**Alternatives.** Move memory into Cortex: rebuilds something that works. Two memories: they will disagree.

---

## ADR-008: One codebase, local and hosted modes

**Context.** Useful context includes uncommitted files, ignored notes and a repository without a remote. A hosted service cannot see them. A portfolio needs a public demo.

**Decision.** Shared packages; local mode reads folders, hosted mode clones public repositories. Databases are separate.

**Consequences.** Private code is not stored on a server. Two ways to start a sync must be tested. Local use needs Docker running.

**Alternatives.** Hosted only: misses the most valuable context. Local only: no demo.

---

## ADR-009: Postgres everywhere, exact vector search

**Context.** The real corpus is about 5,800 chunks. HNSW with a filter can return too few results.

**Decision.** Keep Postgres and pgvector in both modes. Search vectors exactly within the permitted sources.

**Consequences.** Perfect vector recall and no index tuning. Query time grows with the scope. Local mode fails without Docker, with a clear message.

**Alternatives.** An embedded local store would remove Docker, but adds a second storage path. Reconsider if Docker being off actually interrupts use. A vector database adds a system with no measured benefit.

**Revisit when** exact search exceeds 200 ms at p95.

---

## ADR-010: BM25 in process replaces Postgres FTS

**Context.** Today's query needs every word to match. On 48 questions it returned nothing for 42. BM25 on the same chunks put the right passage in the top 5 for 46, against 30 for the best Postgres variant, or 19 when searching all projects.

**Decision.** A small BM25 implementation in TypeScript, built per source from Postgres and cached in memory.

**Consequences.** No extension, so any Postgres host works. We own about 100 lines and their tests. Memory grows with the corpus. The evidence covers documentation questions written by a model; code is still to be tested.

**Alternatives.** FTS with OR: clearly weaker. `pg_textsearch`: the natural next step, but needs PostgreSQL 17. ParadeDB: AGPL. Elasticsearch: far too large.

**Revisit when** a scope exceeds 100,000 chunks.

---

## ADR-011: Deterministic context assembly

**Context.** Assembly can be rules, an LLM, or both.

**Decision.** Rules only: retrieve, filter, remove duplicates, diversify, fill a token budget, explain. Strategies are settings.

**Consequences.** Fast, cheap, testable, and the reasons are true by construction. Cortex will not notice on its own that a question needs a second search; the calling agent can call again.

**Alternatives.** An agent inside Cortex: slower, costs more, and repeats what the caller already does. LLM compression: can distort sources. Pointers to the full text are safer.

---

## ADR-012: MCP over stdio with three read-only tools

**Context.** The first consumer is Claude Code on the same computer. The current MCP revision (2026-07-28) differs a lot from earlier ones.

**Decision.** TypeScript SDK v2, stdio, in a separate app. Tools: `get_context`, `search`, `read_source`. One prompt. No resources and no writes.

**Consequences.** No OAuth work now. Works with other MCP clients that support stdio. Zod 4 stays inside this app.

**Alternatives.** Remote HTTP: needs OAuth and hosting of private data. One tool per feature: more choices for the model to get wrong. SDK v1: the fallback if v2 fails the first test in T17.

---

## ADR-013: Authorization through a required scope

**Context.** The web API, the CLI and the MCP server read the same content. The access rule belongs in one place that no interface can skip.

**Decision.** Every function that reads content takes a `Scope` that only `resolveScope()` can create. The filter runs inside each search channel, before ranking.

**Consequences.** Forgetting authorization becomes a type error instead of a leak. Raw SQL can still bypass it, so isolation tests cover every read path. Row-level security is not used yet.

**Alternatives.** Filtering after retrieval: leaks through counts and rankings, and returns too few results. Row-level security now: owners bypass it by default, so it needs a second database role, for a single user.

---

## ADR-014: Newer Voyage models, opt-in per project

**Context.** `voyage-code-3` and `rerank-2` are listed as older models. Voyage may train on inputs unless the account opts out.

**Decision.** `voyage-code-4` at 1024 dimensions and `rerank-3`. A project is sent only if its configuration allows it, and only after the account has opted out.

**Consequences.** Everything is re-embedded once, for about $0.20 locally. Old and new Hono numbers are not directly comparable. Projects without permission still work with BM25.

**Alternatives.** Local model `voyage-4-nano`: kept as a fallback, license unconfirmed. Other vendors: a second company receiving private code.

---

## ADR-015: Value is proven against plain file search

**Context.** Claude Code already searches files well. Better retrieval metrics alone do not show that Cortex is useful.

**Decision.** Compare the same agent with and without Cortex on real questions. The pass rule is written down before the run ([03](03-product-roadmap.md) section 4). Failing stops the project's expansion.

**Consequences.** The result may be negative and will still be published. Eighteen holdout questions give a decision, not a statistical proof.

**Alternatives.** Retrieval metrics only: they measure the engine, not the benefit. Public benchmarks: they do not contain cross-project reuse.
