# Cortex Week 3 — Hybrid Retrieval Implementation Plan

> Source: Notion page **"Cortex week four"** (content is labeled "Week 3" throughout — the
> page title is a misnomer; this is the retrieval week, no agent/chat yet).
> This plan is adapted to the **actual current codebase** as of 2026-05-27. Where the Notion
> code conflicts with the real code, this plan uses the corrected version and calls it out in
> a **⚠ Delta** note. Apply this plan top-to-bottom.

## Goal

Add hybrid code retrieval to Cortex: Voyage embeddings + Postgres FTS, fused with Reciprocal
Rank Fusion (RRF), then a Voyage reranker as second stage. Deliver a CLI (`pnpm cortex query`)
and a side-by-side retrieval playground page in the web app. No agent, no chat UI.

## Architecture decisions (unchanged from Notion)

- Embedding model: `voyage-code-3`, output dimension **1024** (matches existing `vector(1024)` custom type).
- Rerank model: `rerank-2`.
- HNSW index (`vector_cosine_ops`, m=16, ef_construction=64) for vector search.
- Generated `tsvector` column + GIN index for full-text search.
- RRF (k=60) for fusion — ranks, not scores. Cross-encoder rerank narrows top-20 → top-5.

---

## Current-state facts the implementing agent must know

These were verified against the repo. Do not re-derive; trust and build on them.

- **Monorepo**: pnpm workspaces, globs `apps/*` and `packages/*` (`pnpm-workspace.yaml`).
  Package manager `pnpm@10.7.0`. Root `package.json` has `dotenv-cli` as a devDependency
  (alias `dotenv`) — use it for the CLI script.
- **`@cortex/db`** (`packages/db`): `main`/`types`/`exports` all point at `./src/client.ts`
  (raw TS, no build step for tsx consumers). `client.ts` exports `db`, everything from
  `./schema`, type `DB`, and re-exports drizzle helpers **`{ eq, gt, and, sql }`**.
  `isNull` / `inArray` are **NOT** re-exported yet — Step 1 fixes this.
- **`vector` custom type** is **already defined** in `packages/db/src/schema.ts` (lines ~78-88),
  returns `vector(1024)`. Keep it; do not redefine.
- **`chunks` table** columns (snake_case in DB, camelCase Drizzle keys): `id, repositoryId,
  filePath, fileType, language, symbolName, symbolKind, startLine, endLine, content,
  contentHash, tokenCount, createdAt`. No `embedding`, no `fts_vector`, no `embedded_at` yet.
- **`repositories.status`** enum already includes `'embedding'` and `'ready'` — no schema change
  needed for status.
- **Existing migrations**: `0000_*`, `0001_*`. **There is NO `CREATE EXTENSION vector`
  anywhere.** The new migration MUST enable the extension before adding the vector column.
- **Worker**: `apps/worker/src/index.ts` (BullMQ Worker, concurrency 2) → calls
  `ingestRepository` in `apps/worker/src/ingest.ts`. Worker `package.json` deps:
  `@cortex/db`, `@cortex/queue`, `bullmq`, `simple-git`, `tmp`, tree-sitter/remark.
  **No `drizzle-orm`, no `p-limit`, no embeddings package.**
- **API**: Hono on Node (`apps/api/src/index.ts`). Routes mounted: `/health`, `/me`,
  `/repositories`, `/chunks`. CORS configured from `WEB_URL` (comma-sep allow-list,
  `credentials: true`). Auth middleware at `apps/api/src/middleware/auth.ts` exports
  **`requireAuth`** and type **`AuthVariables`** (shape `{ Variables: { user: {...} } }`).
  ⚠ The Notion plan imports `AuthContext` — that name does **not** exist. Use `AuthVariables`.
  Auth reads session from cookie `authjs.session-token` / `__Secure-authjs.session-token`.
- **Web → API auth path**: client-side calls go through a **same-origin proxy**, not the API
  URL directly. `next.config.ts` rewrites `/api/proxy/:path*` → `${API_URL}/:path*`.
  `apps/web/src/lib/api.ts` exports `PROXY_BASE = '/api/proxy'`. This keeps the session cookie
  attached. ⚠ The Notion playground fetches `${NEXT_PUBLIC_API_URL}/retrieve` with
  `credentials:'include'` — that is a cross-site request and the cookie will NOT be sent in
  production. **Use `PROXY_BASE` instead** (Step 7).
- **`@cortex/db` is the only workspace pkg in Next's `transpilePackages`**. The playground is a
  client component that does NOT import any workspace package, so no change needed there.

---

## MANUAL SETUP — Victor does these (not the agent)

The implementing agent should **assume these are done** and reference the env var names. Do not
script account signups or secret values.

1. **Voyage AI account + API key.** Sign up at voyageai.com, create an API key.
   - Add `VOYAGE_API_KEY=...` to the root **`.env.local`** (loaded by worker + api + CLI via
     `dotenv -e ../../.env.local` / `dotenv -e .env.local`).
   - Add `VOYAGE_API_KEY` to **Railway** for BOTH the `api` and `worker` services
     (separate key from dev recommended). The worker generates embeddings during ingestion;
     the api uses Voyage for query embedding + rerank in the `/retrieve` route.
2. **Confirm pgvector is available** on both Postgres targets:
   - Local Docker Postgres (port 5433) must be a pgvector-capable image (e.g.
     `pgvector/pgvector:pg16`). If the current image is plain `postgres`, switch it in
     `docker-compose` and recreate the volume.
   - Neon (prod): pgvector is supported; the migration's `CREATE EXTENSION IF NOT EXISTS vector`
     will enable it.
3. **Run the migration** after the agent generates + edits it (Step 2):
   `pnpm --filter @cortex/db db:migrate` against local, then against prod (Neon) `DATABASE_URL`.
4. **Re-ingest the demo repos** so existing chunks get embeddings (existing Week-2 chunks have
   `embedded_at = NULL`). Easiest: from the dashboard, delete + re-add each repo, OR run
   `DELETE FROM chunks WHERE repository_id = '...'` then re-trigger ingestion. Do this for Hono,
   FastAPI, and Reachly, locally and in prod.
5. **Build the HNSW + GIN indexes AFTER the first full embed** (see Step 2 note). Victor runs the
   index-creation SQL once data exists, locally and in prod.
6. **Deploy**: push the worker + api changes to Railway, web to Vercel. Set the new env vars
   before the deploy goes live.

Cost note: embedding all three demo repos is ~$2-5 the first time, cents thereafter.

---

## Implementation steps (agent applies these)

### Step 1 — Schema + db exports

**File: `packages/db/src/client.ts`** — extend the drizzle re-export so worker/embeddings can
import `isNull` without taking a direct `drizzle-orm` dependency (keeps a single drizzle version).

```typescript
// was: export { eq, gt, and, sql } from 'drizzle-orm';
export { eq, gt, and, sql, isNull, inArray, desc, asc } from 'drizzle-orm';
```

**File: `packages/db/src/schema.ts`** — add two columns to the `chunks` table definition and a
partial index. Keep the existing `vector` custom type as-is. Add the `embedding` and `embeddedAt`
columns; do **NOT** add `fts_vector` to the Drizzle schema (it is a Postgres *generated* column
we manage via raw SQL — Drizzle can't express it and would try to drop it).

```typescript
export const chunks = pgTable('chunks', {
  // ... all existing columns unchanged ...
  tokenCount: integer('token_count'),
  embedding: vector('embedding'),              // NEW
  embeddedAt: timestamp('embedded_at'),        // NEW — note camelCase key, snake_case column
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  repoIdx: index('chunks_repo_idx').on(table.repositoryId),
  repoPathIdx: index('chunks_repo_path_idx').on(table.repositoryId, table.filePath),
  uniqueChunk: uniqueIndex('chunks_unique_position').on(table.repositoryId, table.filePath, table.startLine),
}));
```

> ⚠ **Delta**: The Notion plan's worker code references `chunks.embedded_at`. The Drizzle
> property is **`chunks.embeddedAt`** (the string `'embedded_at'` is only the DB column name).
> All TS code in this plan uses `chunks.embeddedAt`.

### Step 2 — Migration (generate, then hand-edit)

Generate:
```bash
pnpm --filter @cortex/db db:generate
```

Drizzle will emit `ALTER TABLE chunks ADD COLUMN embedding vector(1024)` and
`ADD COLUMN embedded_at timestamp`. **Hand-edit the generated SQL file** so it:
(a) enables the extension FIRST, (b) adds the generated FTS column, (c) adds the partial
unembedded index. **Do NOT put the HNSW or GIN index in the migration** — build those after the
first embed (see note). Final migration body should look like:

```sql
-- MUST come before any vector column / index
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint

-- Drizzle-generated:
ALTER TABLE "chunks" ADD COLUMN "embedding" vector(1024);--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embedded_at" timestamp;--> statement-breakpoint

-- Generated tsvector column for full-text search (raw SQL — Drizzle can't express this)
ALTER TABLE "chunks" ADD COLUMN "fts_vector" tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(symbol_name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(file_path, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'C')
  ) STORED;--> statement-breakpoint

-- Fast "find chunks needing embedding" scan
CREATE INDEX "chunks_unembedded_idx" ON "chunks" ("repository_id") WHERE "embedded_at" IS NULL;
```

> **HNSW + GIN built post-backfill (Victor, manual Step 5).** Building HNSW on an empty table
> then inserting performs poorly; the Notion guide explicitly warns to build it *after* data
> exists. Keep this SQL as a separate snippet (e.g. `packages/db/migrations/manual_indexes.sql`,
> committed for reference) to run via psql once the demo repos are embedded:
>
> ```sql
> CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw_idx ON chunks
>   USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
> CREATE INDEX IF NOT EXISTS chunks_fts_idx ON chunks USING gin (fts_vector);
> ```
>
> Verify usage afterward with `EXPLAIN ANALYZE` — vector queries should show
> `Index Scan using chunks_embedding_hnsw_idx`.

### Step 3 — New package `packages/embeddings`

Create the package. It depends on `@cortex/db` (for `db`, `chunks`, and drizzle helpers) plus
`p-retry` and `p-limit`. No build step required — consumers either run via `tsx` (worker, cli)
or typecheck via `tsc` resolving the `src` entry (same pattern as `@cortex/db`).

**`packages/embeddings/package.json`**
```json
{
  "name": "@cortex/embeddings",
  "version": "1.0.0",
  "private": true,
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": { "build": "tsc --project tsconfig.json" },
  "packageManager": "pnpm@10.7.0",
  "dependencies": {
    "@cortex/db": "workspace:*",
    "p-limit": "^6.1.0",
    "p-retry": "^6.2.0"
  },
  "devDependencies": {
    "@types/node": "^20",
    "typescript": "^5"
  }
}
```

**`packages/embeddings/tsconfig.json`** — mirror the other packages' tsconfig (module NodeNext or
the repo's shared base; match `packages/db/tsconfig.json`). Target ES2022, `strict: true`,
`noEmit` is fine for typecheck-only.

**`packages/embeddings/src/voyage.ts`** — copy verbatim from the Notion plan (the `VoyageClient`
class with `embed` + `rerank`, `estimateTokens`, `packBatches`). It only uses `p-retry` and
`fetch`; no codebase-specific changes needed. Models: `voyage-code-3` / `rerank-2`, dim 1024.

**`packages/embeddings/src/retrieval.ts`** — copy `RetrievedChunk`, `vectorSearch`, `ftsSearch`,
`hybridSearch`, `retrieve`, `buildRerankInput` from the Notion plan, with this import fix:

> ⚠ **Delta**: Import drizzle helpers from `@cortex/db`, not `drizzle-orm` (embeddings has no
> direct drizzle-orm dep). The Notion code does `import { eq, sql } from 'drizzle-orm'`;
> change to:
> ```typescript
> import { db, chunks, sql } from '@cortex/db';
> import { VoyageClient } from './voyage';
> ```
> (`eq` is unused in `retrieval.ts`'s raw-SQL queries — drop it. `vectorSearch`/`ftsSearch`
> use raw `sql` template literals, which is correct since `fts_vector`/`embedding` raw ops
> aren't in the Drizzle schema.)

**`packages/embeddings/src/index.ts`**
```typescript
export { VoyageClient, packBatches, estimateTokens } from './voyage';
export type { EmbedInputType, EmbedRequest, EmbedResponse } from './voyage';
export {
  vectorSearch, ftsSearch, hybridSearch, retrieve,
} from './retrieval';
export type {
  RetrievedChunk, HybridOptions, RetrieveOptions,
} from './retrieval';
```

> **Note on `db.execute<T>()` typing**: the Notion code calls `db.execute<{...}>(sql\`...\`)` and
> `.map`s the result. With drizzle's postgres-js driver this returns an array-like `RowList`.
> If TypeScript rejects the generic, cast instead:
> `const rows = (await db.execute(sql\`...\`)) as unknown as Array<{...}>;`. Behaviorally
> equivalent.
>
> **Note on the UNNEST batch update** (`unnest(${ids}::uuid[])`): drizzle's `sql` template binds
> JS arrays as parameters and postgres-js encodes them as Postgres arrays. If the cast fails at
> runtime, fall back to driver array binding (`sql.array`) or per-row updates. Verify against the
> local DB during Step 5 testing.

### Step 4 — Worker: embedding step in ingestion

**`apps/worker/package.json`** — add deps:
```json
"@cortex/embeddings": "workspace:*",
"p-limit": "^6.1.0"
```
(No `drizzle-orm` needed — import `isNull`/`eq`/`and`/`sql` from `@cortex/db`.)

**`apps/worker/src/embedding.ts`** (new) — copy from the Notion plan with these fixes:

> ⚠ **Deltas**:
> - Imports: `import { db, chunks, eq, isNull, and, sql } from '@cortex/db';` (NOT from
>   `drizzle-orm`; drop the unused `inArray`).
> - Use `chunks.embeddedAt` everywhere the Notion code writes `chunks.embedded_at`
>   (the `.where(... isNull(chunks.embeddedAt))` filter and any select).
> - Keep `import pLimit from 'p-limit';` and `import { VoyageClient, packBatches } from '@cortex/embeddings';`.
> - The raw UNNEST update writes `embedded_at = now()` (DB column name) — that's raw SQL, leave
>   it as the snake_case column. Only Drizzle query-builder references use `embeddedAt`.

The module instantiates `new VoyageClient(process.env.VOYAGE_API_KEY!)` at load — the worker's
dev script already loads `../../.env.local`, and Railway provides the var in prod.

**`apps/worker/src/ingest.ts`** — insert the embedding phase between the chunk-insert loop and the
"mark ready" update. Currently the ready update is at ~line 72. Change to:

```typescript
import { db, repositories, chunks, ingestionJobs, eq } from '@cortex/db';
// ... existing imports ...
import { embedRepository } from './embedding';   // NEW

// ... inside ingestRepository, after the `if (buffer.length > 0) {...}` flush
//     and BEFORE the `status: 'ready'` update:

await db.update(repositories)
  .set({ status: 'embedding', statusMessage: 'Generating embeddings...' })
  .where(eq(repositories.id, repositoryId));
await onStatus('embedding', 'Generating embeddings...');

await embedRepository(repositoryId, async (progress) => {
  await db.update(repositories)
    .set({ statusMessage: `Embedding chunks: ${progress.done}/${progress.total}` })
    .where(eq(repositories.id, repositoryId));
});

// then the existing `status: 'ready'` update runs as before
```

> ⚠ The Notion ingest snippet uses a different status-update helper shape. Match the **actual**
> `ingest.ts` patterns: it uses `db.update(repositories).set({...}).where(eq(...))` and a local
> `onStatus(status, message?)` callback (signature already in the file). `embedRepository`'s
> progress callback may be async — `await` it.

### Step 5 — CLI app `apps/cli`

```
apps/cli/
  package.json
  tsconfig.json
  src/index.ts
```

**`apps/cli/package.json`**
```json
{
  "name": "@cortex/cli",
  "version": "1.0.0",
  "private": true,
  "packageManager": "pnpm@10.7.0",
  "dependencies": {
    "@cortex/db": "workspace:*",
    "@cortex/embeddings": "workspace:*",
    "commander": "^12.1.0"
  },
  "devDependencies": {
    "@types/node": "^20",
    "tsx": "^4.22.3",
    "typescript": "^5"
  }
}
```

**`apps/cli/src/index.ts`** — copy from the Notion plan (the `query <repoName> <question>` command
with `--mode`, `--top-k`, `--no-rerank`, using `vectorSearch`/`ftsSearch`/`hybridSearch`/`retrieve`
and looking up the repo by `repositories.githubFullName`). Import drizzle `eq` from `@cortex/db`.

**Root `package.json`** — add the script. ⚠ **Delta**: the Notion version
(`"cortex": "tsx apps/cli/src/index.ts"`) will NOT load env vars, so `DATABASE_URL` /
`VOYAGE_API_KEY` are undefined. Use the root `dotenv` (dotenv-cli is already a root devDep):

```json
"scripts": {
  "test": "echo \"Error: no test specified\" && exit 1",
  "cortex": "dotenv -e .env.local -- tsx apps/cli/src/index.ts"
}
```

Usage (after migration + a backfill embed of at least one repo):
```bash
pnpm cortex query honojs/hono "how does route param type inference work" --mode vector
pnpm cortex query honojs/hono "createMiddleware" --mode fts
pnpm cortex query honojs/hono "how do I write custom middleware" -k 5         # full pipeline
pnpm cortex query honojs/hono "createMiddleware" -k 5 --no-rerank
```

### Step 6 — API `/retrieve` route

**`apps/api/package.json`** — add dep: `"@cortex/embeddings": "workspace:*"`.

**`apps/api/src/routes/retrieve.ts`** (new) — copy from the Notion plan with the auth fix:

> ⚠ **Delta**: Use the real auth exports:
> ```typescript
> import { requireAuth, type AuthVariables } from '../middleware/auth';
> // ...
> export const retrieveRoute = new Hono<AuthVariables>();
> retrieveRoute.use('*', requireAuth);
> ```
> (`AuthContext` from the Notion plan does not exist.) The handler's `c.get('user')` works with
> `AuthVariables`. Keep the workspace-membership authorization join
> (`repositories ⋈ workspaceMembers` filtered by `user.id`) — those tables exist in
> `@cortex/db`. Instantiate `new VoyageClient(process.env.VOYAGE_API_KEY!)` at module load.

**`apps/api/src/index.ts`** — mount the route alongside the others:
```typescript
import { retrieveRoute } from './routes/retrieve';
// ...
app.route('/retrieve', retrieveRoute);
```

### Step 7 — Web playground page

**`apps/web/src/app/dashboard/repositories/[id]/playground/page.tsx`** (new) — copy the Notion
playground client component, with the fetch path fix:

> ⚠ **Delta**: Do NOT fetch `${process.env.NEXT_PUBLIC_API_URL}/retrieve` directly — in prod the
> session cookie is cross-site and won't be sent. Fetch through the same-origin proxy that the
> rest of the app uses:
> ```typescript
> import { PROXY_BASE } from '@/lib/api';   // PROXY_BASE = '/api/proxy'
> // ...
> const res = await fetch(`${PROXY_BASE}/retrieve`, {
>   method: 'POST',
>   credentials: 'include',
>   headers: { 'Content-Type': 'application/json' },
>   body: JSON.stringify({ repositoryId: id, query, mode, topK: 10 }),
> });
> ```
> The proxy rewrite (`/api/proxy/:path*` → Railway API) is already configured in
> `next.config.ts`; no config change needed. The `[id]` param is the repository UUID — the API
> route validates it's a UUID and authorizes workspace membership.

Optionally add a "Playground" link on the repo page
(`apps/web/src/app/dashboard/repositories/[id]/page.tsx`) pointing to
`/dashboard/repositories/${id}/playground`.

### Step 8 — Install, typecheck, commit

```bash
pnpm install                       # links new workspace pkgs + new deps
pnpm --filter @cortex/embeddings build   # typecheck embeddings
pnpm --filter @cortex/api build          # typecheck api (resolves @cortex/embeddings src)
pnpm --filter @cortex/worker build       # typecheck worker
pnpm --filter @cortex/web build          # ensure web still builds
```

Fix any type errors (most likely spots: `db.execute<T>` generic, the UNNEST update — see notes in
Step 3). Commit per logical chunk (schema+migration, embeddings pkg, worker, cli, api, web).

---

## End-to-end verification (after Victor's manual migration + backfill)

1. **Embedding completeness** — after re-ingesting a repo:
   ```sql
   SELECT count(*) total, count(embedding) embedded,
          count(*) FILTER (WHERE embedded_at IS NOT NULL) marked
   FROM chunks;
   ```
   All three numbers match.
2. **Index usage** — `EXPLAIN ANALYZE` a vector query shows
   `Index Scan using chunks_embedding_hnsw_idx`; an FTS query uses `chunks_fts_idx`.
3. **CLI** — `pnpm cortex query honojs/hono "..."` returns ranked chunks for each `--mode`
   (vector / fts / hybrid / full). Semantic queries favor vector; identifier lookups favor FTS;
   hybrid wins both.
4. **API** — authenticated POST `/api/proxy/retrieve` (via the web app) returns
   `{ results, latencyMs, mode }`; unauthenticated returns 401; wrong-workspace repo returns 404.
5. **Playground** — `/dashboard/repositories/<id>/playground` renders 4 columns side-by-side with
   latency numbers. Run ~20 hand-crafted queries across Hono / FastAPI / Reachly; note (don't fix)
   any top-5 misses — these become Week 6 eval cases.

## Definition of done (Notion checklist, mapped)

- [ ] `chunks.embedding` populated for all chunks (Step 2 migration + Step 4 worker + backfill)
- [ ] `chunks.fts_vector` generated column populated (auto on insert/update)
- [ ] HNSW index built post-backfill and used (manual Step 5 + verify)
- [ ] GIN index built and used by FTS
- [ ] Voyage worker handles batching / retries / partial failures (`packBatches` + `p-retry` + `p-limit`)
- [ ] All three demo repos fully embedded (local + prod)
- [ ] vector / fts / hybrid(RRF) / rerank all working
- [ ] CLI `pnpm cortex query <repo> "<q>"` returns ranked chunks
- [ ] Playground compares 4 strategies side-by-side
- [ ] ~20 hand-tested queries, notes saved for Week 6
- [ ] Committed + deployed (Railway api+worker, Vercel web)

## Sharp edges (from Notion — keep in mind)

- `<=>` is cosine **distance** (0=identical … 2=opposite). Similarity = `1 - distance/2`.
  `vectorSearch` already converts — don't double-convert.
- Use `websearch_to_tsquery`, not `plainto_tsquery` (handles user input / operators gracefully).
- Don't share Voyage keys between dev and prod; track spend in the Voyage dashboard.
- HNSW `ef_search` (default 40) is a query-time recall/latency knob for Week 6 — not needed now.
- Generated `tsvector` recomputes on every row UPDATE — fine for insert-only ingestion; batch if a
  re-chunk feature is ever added.
```
