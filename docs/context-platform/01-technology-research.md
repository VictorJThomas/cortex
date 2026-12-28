# 01. Technology research

Date: 2026-12-23. Sources were read on this date. Evidence labels are defined in [00](00-architecture-assessment.md).

Sizing used throughout **[measured]**: 8 projects, about 5,800 chunks, 1.7M estimated tokens.

## 1. Recommended stack

| Area | Choice | Changes today's stack? |
|---|---|---|
| Backend | Modular monolith, one codebase, two run modes | No |
| Database | Postgres 16 with pgvector | No |
| Vector search | Exact scan over the permitted sources | Yes, no HNSW needed locally |
| Keyword search | BM25 in TypeScript, in memory | Yes, replaces FTS |
| Fusion | RRF, k=60 | No |
| Embeddings | Voyage `voyage-code-4`, 1024 dimensions | Model only |
| Rerank | Voyage `rerank-3` | Model only |
| Relationships | Relational rows and identifier lookup | No graph |
| Ingestion | In-process locally, BullMQ hosted | Local mode is new |
| File storage | Postgres `text` column | No object storage |
| Agent interface | MCP over stdio, TypeScript SDK v2 | New |
| Observability | pino plus a `context_packs` table | New table |
| Tests | `node:test` run by `tsx` | New, no new dependency |
| Auth | Local: the OS user. Hosted: Auth.js as now | No |
| Admin UI | Existing Next.js app | One page |

## 2. Backend shape

| Option | For | Against |
|---|---|---|
| **Modular monolith (chosen)** | Shared code between MCP, CLI, API and worker; one place to debug | Needs discipline at package borders |
| Distributed services | Independent scaling | No load to scale. Adds network failures and deployment work |

## 3. Database and vector search

| Option | For | Against | Result |
|---|---|---|---|
| **Postgres + pgvector** | Already used; text, vectors, evals in one transaction | BM25 is not built in | **Chosen** |
| Qdrant | Server-side fusion with `rrf` and `dbsf` ([docs](https://qdrant.tech/documentation/concepts/hybrid-queries/)) | Second store to sync and secure; no need at 5,800 chunks | Rejected |
| Managed vector service | No operations | Private code in another vendor, cost, lock-in | Rejected |
| Embedded store (SQLite or files) for local mode | No Docker | A second storage path beside the hosted one; evals would need porting | Deferred, see ADR-009 |

**Exact or approximate?** pgvector does exact search by default, "which provides perfect recall" ([README](https://github.com/pgvector/pgvector)). It also says exact indexes suit conditions that match few rows. Our filter is always a list of permitted sources, so exact search avoids the filtered-HNSW problem of returning too few rows. **[assumption]** Latency stays under 100 ms for 13,000 chunks; T10 measures it.

Memory: one idle Postgres 16 container used 50 MiB on the target machine **[measured]**, on a 32 GB machine with 13 GB free at the time.

## 4. Keyword search

| Option | Facts | Result |
|---|---|---|
| Postgres FTS as it is | Joins words with AND; ranking uses no global information ([docs](https://www.postgresql.org/docs/current/textsearch-controls.html)). 10% passage@5 | Rejected |
| Postgres FTS with OR | 63% in one project, 40% across eight | Rejected |
| **BM25 in process** | 96% in both cases. About 100 lines, no dependency, works on any Postgres host | **Chosen** |
| [`pg_textsearch`](https://github.com/timescale/pg_textsearch) | Real BM25 in Postgres, PostgreSQL License, generally available. Needs PostgreSQL 17+ and `shared_preload_libraries` | Deferred. Best upgrade if the corpus outgrows memory |
| [ParadeDB `pg_search`](https://github.com/paradedb/paradedb) | BM25 index in Postgres. Community edition is AGPL-3.0 | Rejected: license and operations |
| Elasticsearch or OpenSearch | Mature | Rejected: another service for 5,800 chunks |

Limits of in-process BM25: the index is rebuilt when a process starts and uses memory per loaded source. **[assumption]** Under 200 MB for the local corpus and for the largest demo repository (13,054 chunks). T09 measures it. Revisit above 100,000 chunks in one scope.

## 5. Embeddings

Prices are per million tokens, from [Voyage pricing](https://docs.voyageai.com/docs/pricing).

| Option | Facts | Result |
|---|---|---|
| **`voyage-code-4`** | $0.12, 200M free tokens, 32K context, 256 to 2048 dimensions; recommended for code retrieval and coding agents ([docs](https://docs.voyageai.com/docs/embeddings)) | **Chosen** |
| `voyage-code-3` (today) | $0.18, listed under older models, no free tokens | Replace |
| `voyage-4-large` | $0.12, general purpose | Compare in T18 if documentation questions score poorly |
| OpenAI `text-embedding-3-large` | 3072 dimensions by default, 8,192 token input ([docs](https://developers.openai.com/api/docs/guides/embeddings)) | Rejected: adds a vendor with no measured gain |
| `voyage-4-nano` | Open weights, can run locally | Fallback if private code may no longer leave the machine. License and hardware needs not confirmed |

- Vectors from different models cannot be compared, so a change means re-embedding. The full local corpus costs about **$0.20** at list price.
- `voyage-code-4` beating `voyage-code-3` on our data is an **[assumption]**, tested in T18.

**Data handling.** By default the [terms](https://www.voyageai.com/tos) allow training on submitted content. An organization admin with a payment method can opt out, after which inputs are discarded after processing ([FAQ](https://docs.voyageai.com/docs/faq)). It is not retroactive, and it may void free tokens. Opting out is a precondition for indexing private projects.

**Context for each chunk.** Anthropic reported that adding context to chunks cut top-20 retrieval failures by 35% for embeddings, 49% with contextual BM25, and 67% with reranking ([post](https://www.anthropic.com/news/contextual-retrieval)). They generated the context with a model. We prepend project, path and symbol instead: free and deterministic. Whether that captures part of the gain is an **[assumption]**, tested in T18.

## 6. Reranking

| Option | Facts | Result |
|---|---|---|
| **Voyage `rerank-3`** | $0.05 per million tokens, 32K context ([docs](https://docs.voyageai.com/docs/reranker)) | **Chosen** |
| `rerank-2` (today) | Older model, 16K context | Replace |
| Cohere `rerank-v5.0-pro` / `-fast` | Current models ([docs](https://docs.cohere.com/docs/rerank-overview)) | Rejected: second vendor for private code |
| LLM as reranker | Flexible | Rejected: slow and costly per call |

Reranking must earn its place against BM25 alone at Gate 1. If it does not, private projects drop it.

## 7. Relationships

| Option | Result |
|---|---|
| **Relational rows plus identifier lookup** | **Chosen.** "Who mentions `requireAuth`?" is a keyword lookup. Commit-to-file links are an array column |
| Import graph from tree-sitter | Deferred until Phase 2 questions fail because of it |
| [Apache AGE](https://age.apache.org/) or Neo4j | Rejected: no use case needs multi-hop graph queries |

## 8. Ingestion and workflow

| Option | Facts | Result |
|---|---|---|
| **In-process sync (local)** | The full corpus chunks in about 3 seconds | **Chosen** |
| **BullMQ (hosted)** | Already used; retries must be configured | **Keep** |
| [pg-boss](https://github.com/timgit/pg-boss) | Would remove Redis from the queue, needs Node 22.12+ | Rejected: chat streaming needs Redis anyway |
| [Temporal](https://docs.temporal.io/temporal) | A server plus a database | Rejected: no long-running workflow |

## 9. MCP

- Current revision is [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md). It removed protocol sessions and the initialize handshake, and deprecated sampling, roots and logging. Older tutorials are out of date.
- SDK v2 is the [stable line](https://github.com/modelcontextprotocol/typescript-sdk). `@modelcontextprotocol/server` is at 2.6.0, needs Node 20+ and depends on Zod 4.2+ (npm registry). The rest of Cortex uses Zod 3.25, so the server is its own app with its own Zod.
- On stdio the server must not write anything but MCP messages to stdout, and may log to stderr ([spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio.md)). `createLogger` writes to stdout today, so the MCP app needs a stderr destination.
- Authorization is optional. Stdio servers should read credentials from the environment ([spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization.md)). A remote server needs OAuth 2.1 resource-server behavior, which is why it is deferred.

| Primitive | Use? | Why |
|---|---|---|
| Tools | Yes, three | The agent decides when to call |
| Prompts | Yes, one | Lets the user ask for a pack directly |
| Resources | No | Chosen by the application, duplicates `read_source` |
| Elicitation, tasks | No | No use case |

**Claude Code** ([MCP docs](https://code.claude.com/docs/en/mcp)): user scope makes a server available in all projects. The documentation gives a default output limit of 25,000 tokens with a warning above 10,000, so packs default to 6,000. Prompt hooks can add context, capped at 10,000 characters ([hooks](https://code.claude.com/docs/en/hooks)). These limits came from summarized pages; T17 confirms them.

**Alternatives to MCP.** A CLI alone works but is not discoverable by agents. Framework adapters (LangChain and similar) are rejected: MCP already covers them.

## 10. Observability

| Option | Facts | Result |
|---|---|---|
| **`context_packs` rows and pino** | Query, candidates, reasons, tokens, latency and cost per pack, in SQL | **Chosen** |
| OpenTelemetry | GenAI and MCP conventions moved to [their own repository](https://github.com/open-telemetry/semantic-conventions-genai); stability not confirmed | Deferred until there is more than one process to trace |
| [Langfuse self-hosted](https://langfuse.com/self-hosting) | Needs Postgres, Redis, ClickHouse and blob storage | Rejected: heavier than Cortex |

## 11. Evaluation and tests

- **Retrieval metrics:** keep our own, about 100 lines. An evaluation framework adds a dependency, not evidence.
- **Agent benchmark:** the same questions with and without Cortex. See [03](03-product-roadmap.md) section 4.
- **Test runner:** `node:test` is built in and runs TypeScript through `tsx`, which is already installed. [Vitest 5](https://vitest.dev/guide/) needs Node 22.12+ and Vite 6.4+, while the worker image uses Node 20. Choose Vitest later if React component tests are needed.

## 12. Authentication and tenancy

- **Local:** one user. The process trusts the OS account and reads its configuration from the home folder.
- **Hosted:** Auth.js sessions, unchanged. GitHub's `repo` OAuth scope grants read and write to private repositories, and no read-only variant exists ([docs](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)). The demo needs public repositories only, so sign-in asks for `read:user user:email` and not that scope.
- **Row-level security:** superusers and table owners bypass it by default ([docs](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)). It helps only with a separate database role. Deferred until a second tenant exists; scoped queries and isolation tests come first.

## 13. Not confirmed

| Item | Where it is settled |
|---|---|
| Quality of `voyage-code-4` and `rerank-3` on our data | T18 |
| Whether BM25 stays strong on code and on human-written questions | T18 |
| Exact-scan latency and BM25 memory at 13,000 chunks | T09, T10 |
| Claude Code working with SDK v2 on Windows over stdio | T17, first step |
| Which pgvector version the hosted database runs | T29 |
