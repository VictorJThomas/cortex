# Cortex — Operations Runbook

Running Cortex in production. Services: **web** (Vercel), **api** and **worker**
(Railway), **Postgres** (Neon), **Redis** (Upstash).

## Deploy flow

Each service deploys automatically from `release`: **web** on Vercel, **api** and
**worker** on Railway. One push to `release` therefore starts all of them at
once. `/health` on the api reports the running commit from the `GIT_SHA` variable
(`GIT_SHA = ${{ RAILWAY_GIT_COMMIT_SHA }}`).

A push that only changes code can go out that way. A release with migrations, or
with a change to what the queued jobs carry, follows the order below.

## Deploying this version

The database needs migrations `0008` to `0010` before the new api and worker
start. Migrations are not run by any deploy. The previous version works on the
new schema, so migrating first is safe.

1. **Pause automatic deploys** of web, api and worker, then push `release`.
2. **Drain the queues** `ingestion` and `embed`, with the old worker still
   running, and remove the old finished jobs. From a checkout of the new version:

   ```bash
   REDIS_URL='<production Redis URL>' pnpm --filter @cortex/queue exec tsx -e "import('./src/index.ts').then(async (m) => { const q = m.default ?? m; for (const queue of [q.ingestionQueue, q.embedQueue]) { await queue.clean(0, 0, 'completed'); await queue.clean(0, 0, 'failed'); console.log(queue.name, await queue.getJobCounts()); } process.exit(0); })"
   ```

   Repeat until `waiting`, `active` and `delayed` are 0 in both queues. The
   version being replaced keeps its queues in database 0, so leave any database
   number out of the URL for this step.
3. **Migrate**, from the same checkout:

   ```bash
   DATABASE_URL='<production Postgres URL>' pnpm --filter @cortex/db db:migrate
   ```

   Without `DATABASE_URL` in the environment the command reads `.env.local`.
4. **Deploy api and worker together.**
5. **Check `/health`:** `ok` is `true` and `version` is the new commit.
6. **Deploy web.** The new web app needs routes of the new api.
7. Turn automatic deploys on again.

## After the upgrade: "Embed again"

Vectors made by the previous embedding model are not searched
([ADR-014](adr/014-newer-voyage-models.md)). Until a repository is embedded
again, search over it is by keyword only.

- Open each `ready` repository and press **Embed again**, once. The repository
  stays `ready` and searchable while the worker runs.
- A repository indexed by the previous version is first cloned and indexed again,
  with the GitHub access of whoever pressed the button, and then embedded. That
  takes longer and picks up its latest commit.
- It costs money on the Voyage account: `voyage-code-4` is $0.12 per million
  tokens at list price (`packages/shared/src/pricing.ts`). The worker logs the
  `tokens` and `costUsd` of each job as `embedding usage`. For scale, one indexing
  run of `honojs/hono` (2,534 chunks) used 832,481 tokens, about $0.10.
- The limit is **5 per hour per workspace**, shared with "Try again". With more
  repositories than that, spread them over several hours.

## Rollback

- **Railway:** open the service → Deployments → pick the last good deploy →
  "Redeploy". Use for a bad api or worker push.
- **Vercel:** Deployments → previous deployment → "Promote to Production", or
  `git revert` the offending commit and push.
- **Database:** migrations are forward-only. Restore from a Neon backup or write
  a corrective migration.

**Embedding model.** Once repositories have been embedded with the current model,
do not go back to a version that uses the previous one: it would compare its
query vectors with vectors of another model. Roll forward. If going back cannot
be avoided, clear the vectors first:

```sql
update chunks set embedding = null, embedded_at = null, embed_model = null, embed_hash = null
where embed_model = 'voyage-code-4';
```

The older version embeds only repositories marked `failed`, so to restore
semantic search there, set `status = 'failed'` on the affected rows of
`repositories` and use its retry button. That is paid again.

## Reading logs

Logs are structured JSON (pino). Every API request carries a `reqId`, echoed to
the client as the `X-Request-Id` response header.

- **Railway log viewer:** open the api or worker service → Logs.
- **Trace one request:** take `X-Request-Id` from the browser network tab and
  search the api logs for that `reqId`.
- **Worker** logs carry `jobId` and `repositoryId`. An ingestion logs
  `ingestion started`, `clone complete` (`stage: "clone"`), `sync complete`
  (`stage: "sync"`, with counts of files and chunks) and `ingestion finished`; an
  embed job logs `embed retry started` and `embed retry finished`. Both log
  `embedding usage` when they used Voyage.
- Secrets (`authorization`, `cookie`, `*.access_token`, …) are redacted by the
  logger.

## Diagnosing stuck ingestion

1. Check `repositories.status`, `status_message` and `last_error`. The statuses
   are `pending`, `cloning`, `chunking`, `embedding`, `ready` and `failed`.
2. In the worker logs, search by `repositoryId` for the last line. Failures show
   as `ingestion failed`, `retry embedding failed`, `ingestion job failed` or
   `embed job failed`.
3. A job has 3 attempts, with exponential backoff from 5 seconds. A job that
   finds another sync of the same repository running waits 60 seconds and tries
   again, without using up an attempt.
4. A job the queue itself gives up on, for example one whose worker died, is
   settled too: the repository becomes `failed`, and a `ready` one stays `ready`
   with the error.
5. A `failed` repository has a **Try again** button
   (`POST /repositories/:id/retry-embedding`). It ingests again if no sync ever
   finished, and otherwise only embeds what is missing.
6. A `ready` repository whose vectors are incomplete has **Embed again** (the same
   route). If that job fails, the repository stays `ready` and shows the error.
7. If the queue cannot be reached, the api answers `503`. Retry once Redis is
   back.

## Daily cap

`DAILY_CAP_USD` (default `5`) is a budget per workspace and UTC day for chat
turns (`/chat/stream` and `/agent/ask`). Change it in the Railway **api** service
and redeploy.

- When a turn starts, the api (`admitTurn`) holds an estimate of its cost, and
  replaces it with the real cost when the turn ends. A turn is admitted while
  what was spent plus what running turns hold is below the cap.
- `402`: the day's spend has reached the cap. `429` with `code: "budget_held"`:
  running turns may use what is left; try again when one has finished.
- The cap can be passed by one turn, and by more when turns cost more than their
  estimate.
- A hold is a row of `workspace_usage` whose `day` starts with `hold:`. It stops
  counting 10 minutes after the api last renewed it.

## Rate limits

Sliding window per workspace, in Redis:

| Limit | Requests |
|---|---|
| chat (`/chat/stream` and `/agent/ask` together) | 20 per minute |
| cancel a chat turn | 120 per minute |
| retrieve | 60 per minute |
| add a repository | 5 per hour |
| "Embed again" and "Try again" | 5 per hour |
| file tree | 60 per minute |
| file contents | 300 per minute |
| chunk list | 120 per minute |
| eval result | 120 per minute |

A hit returns `429` with `Retry-After`. If Redis does not answer within 5
seconds, these routes return `503`. The numbers are set where `rateLimit` is
called, in `apps/api/src/routes/`.

## REDIS_URL

The api and the worker both require it, and must be given the same value.

- It has to be a `redis://` or `rediss://` URL. `rediss://` uses TLS.
- The database number in the path (`/2`) counts, for queues, rate limits and
  chat streams alike.
- A value that cannot be used stops the process with
  `REDIS_URL is not a valid Redis URL`. The value itself is not logged.

## Node

Development needs Node 22 or later (`.nvmrc`, `engines`), and CI runs 22. The
worker image (`apps/worker/Dockerfile`) is built on Node 20.

## External status pages

- Anthropic: https://status.anthropic.com
- Voyage AI: provider status / dashboard
- GitHub: https://www.githubstatus.com

## Provider hardening checklist

- **Railway api/worker:** restart policy `on_failure`; **no scale-to-zero on api**
  (cold starts kill SSE streams); log retention on.
- **Neon:** connection pooling (PgBouncer) enabled; backups confirmed.
- **Upstash/Redis:** `rediss://` TLS connection string; eviction policy `noeviction`.
- **Optional:** uptime monitor (BetterStack/Cronitor) hitting `/health` every 5 min.
