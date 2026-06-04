# Cortex — Operations Runbook

One-page guide for running Cortex in production. Services: **web** (Vercel),
**api** + **worker** (Railway), **Postgres** (Neon), **Redis** (Upstash).

## Deploy flow

- **web (Vercel):** push to `release` → Vercel auto-builds and deploys.
- **api / worker (Railway):** push to `release` → Railway auto-deploys each service.
- `/health` reports the running commit via the `GIT_SHA` env var
  (`GIT_SHA = ${{ RAILWAY_GIT_COMMIT_SHA }}`).

## Rollback

- **Railway:** open the service → Deployments → pick the last good deploy →
  "Redeploy" (one-click). Use for bad api/worker pushes.
- **Vercel:** Deployments → previous deployment → "Promote to Production", or
  `git revert` the offending commit and push.
- **DB migration gone wrong:** migrations are forward-only. Restore from the
  Neon backup (see below) or hand-write a corrective migration.

## Reading logs

Logs are structured JSON (pino). Every API request carries a `reqId`, echoed to
the client as the `X-Request-Id` response header.

- **Railway log viewer:** open the api or worker service → Logs.
- **Trace one request:** grab `X-Request-Id` from the browser network tab, then
  search the api logs for that `reqId` to reconstruct the full request path
  (`request completed` / `request failed`, plus any `chat stream …` summaries).
- Worker logs are scoped per job with `jobId` / `repositoryId` and per-stage
  durations (`clone` / `chunk` / `embed`).
- Secrets (`authorization`, `cookie`, `*.access_token`, …) are redacted by the
  logger — they should never appear in logs.

## Diagnosing stuck ingestion

1. Check `repositories.status` / `statusMessage` (the dashboard polls this).
2. In Railway worker logs, search by `repositoryId` for the last stage logged.
3. Inspect BullMQ: failed jobs surface as `ingestion job failed` /
   `embed job failed` with the error message.
4. To re-run embedding for a `failed` repo, use the dashboard "Retry embedding"
   button (enqueues the `embed` queue) or POST `/repositories/:id/retry-embedding`.

## Bumping the daily cap

The per-workspace spend cap is the `DAILY_CAP_USD` env var (default `5`), read
by both `checkDailyCap` and the usage UI. Raise it in the Railway **api** service
env and redeploy. The cap is a per-UTC-day budget checked **before** each chat
turn — a single long run can overshoot slightly (acceptable by design).

## Rate limits

Sliding-window per workspace (Redis): chat 20/min, retrieve 60/min,
repo-create 5/hr. A hit returns `429` with `Retry-After`. If prod eval runs or
legitimate bursts trip these, raise the limits in `apps/api/src/middleware/rate-limit.ts`
call sites.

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
