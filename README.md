# Cortex

> Ask any GitHub repository anything.

**Status**: In development — Week 1 foundation complete.

## What is this?

Cortex is an AI-powered codebase assistant. Point it at a GitHub repo, and ask questions across the entire codebase using hybrid semantic + full-text search, AST-aware chunking, and an agentic retrieval loop.

Built as a portfolio project to demonstrate production-grade RAG pipeline engineering.

## Architecture

```
Next.js (Vercel)  ←→  Hono API (Railway)  ←→  Postgres + pgvector (Neon)
                                          ←→  Redis (Railway)
                                          ←→  Anthropic Claude
                                          ←→  Voyage AI (embeddings)
```

Full architecture diagram: see `/docs/architecture.svg` (coming Week 2).

## Tech Stack

| Layer | Choice | Why |
|-------|--------|-----|
| Frontend | Next.js 15, App Router | SSR, server actions, Vercel AI SDK |
| Backend | Hono on Node | Lightweight, edge-ready, type-safe |
| Database | Postgres + pgvector | Native vector search, no extra infra |
| ORM | Drizzle | TypeScript-first, pgvector support |
| Auth | Auth.js v5 | GitHub OAuth, database sessions |
| Embeddings | Voyage `voyage-code-3` | Best-in-class for code retrieval |
| LLM | Claude 3.5 Sonnet | Tool use, long context |

## Local Development

**Prerequisites**: Docker Desktop, Node 20, pnpm 10

```bash
# 1. Clone and install
git clone https://github.com/<you>/cortex
cd cortex
pnpm install

# 2. Start Postgres + Redis
docker compose up -d

# 3. Set up environment
cp .env.example apps/web/.env.local
# Fill in: AUTH_SECRET, AUTH_GITHUB_ID, AUTH_GITHUB_SECRET

# 4. Run migrations
pnpm --filter @cortex/db exec tsx src/migrate.ts

# 5. Start dev servers
pnpm --filter @cortex/api dev   # API on :3001
pnpm --filter web dev           # Web on :3000
```

Open `http://localhost:3000`, sign in with GitHub.

## Roadmap

- [x] Week 1: Monorepo, auth, API skeleton, deployed
- [ ] Week 2: Repo ingestion — clone, AST chunk, BullMQ worker
- [ ] Week 3: Embeddings + hybrid search (pgvector + tsvector, Voyage reranker)
- [ ] Week 4: Agent loop with tool use (Anthropic SDK)
- [ ] Week 5: Chat UI + streaming
- [ ] Week 6: Eval harness
- [ ] Week 7: Rate limiting, observability, multi-tenancy hardening
- [ ] Week 8: Demo video, README polish, job applications
