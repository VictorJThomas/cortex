import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { db, repositories, workspaceMembers, ingestionJobs, eq, and, sql } from '@cortex/db';
import { EMBED_MODEL } from '@cortex/shared/voyage-models';
import { desc } from 'drizzle-orm';
import { ingestionQueue, embedQueue } from '@cortex/queue';
import { readIndexedFile, listIndexedFiles } from '@cortex/agent';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { isUuid } from '../lib/ids';
import { findSource } from '../lib/source';
import { withRedisDeadline } from '../lib/redis';

export const repos = new Hono<AuthVariables>();
repos.use('*', requireAuth);

// Whether a ready repository has text that semantic search misses, for want of a vector of the
// current model. Reads no content. Spelled out: drizzle would print the columns without a table name.
const canReembed = sql<boolean>`repositories.status = 'ready' AND repositories.embed_enabled AND EXISTS (
  SELECT 1 FROM chunks c WHERE c.repository_id = repositories.id
    AND (c.embedding IS NULL OR c.embed_model IS DISTINCT FROM ${EMBED_MODEL}))`;

// The repository, only if the user belongs to its workspace (any of theirs, not just the active one).
async function findMemberRepo(userId: string, id: string) {
  if (!isUuid(id)) return undefined;
  const [row] = await db
    .select({ repo: repositories, canReembed })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, id), eq(workspaceMembers.userId, userId)))
    .limit(1);
  return row && { ...row.repo, canReembed: row.canReembed };
}

function parseGithubUrl(url: string): { fullName: string; owner: string; repo: string } | null {
  const match = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/.*)?$/);
  if (!match) return null;
  return { fullName: `${match[1]}/${match[2]}`, owner: match[1], repo: match[2] };
}

const NOT_QUEUED = 'The job queue is unavailable. Try again in a moment.';

async function queueIngestion(repositoryId: string, userId: string) {
  // The row goes first, so the worker always finds it to update.
  const jobId = randomUUID();
  await db.insert(ingestionJobs).values({ repositoryId, bullJobId: jobId, status: 'queued' });
  try {
    await withRedisDeadline(ingestionQueue.add('ingest', { repositoryId, userId }, { jobId }));
  } catch (err) {
    await db.update(ingestionJobs).set({ status: 'failed', completedAt: new Date(), error: NOT_QUEUED })
      .where(eq(ingestionJobs.bullJobId, jobId));
    throw err;
  }
}

// A repository that waits for a job nobody queued can never leave that state. 'failed' is the
// one that "Try again" works from.
async function markNotQueued(repositoryId: string) {
  await db.update(repositories).set({ status: 'failed', statusMessage: NOT_QUEUED, lastError: NOT_QUEUED })
    .where(eq(repositories.id, repositoryId));
}

repos.get('/', async (c) => {
  const rows = await db
    .select()
    .from(repositories)
    .where(eq(repositories.workspaceId, c.get('workspaceId')))
    .orderBy(desc(repositories.createdAt));

  return c.json({ repositories: rows });
});

const createSchema = z.object({
  githubUrl: z.string().url(),
});

repos.post('/', rateLimit({ name: 'repo-create', windowSeconds: 3600, maxRequests: 5 }), zValidator('json', createSchema), async (c) => {
  const user = c.get('user');
  const { githubUrl } = c.req.valid('json');
  const parsed = parseGithubUrl(githubUrl);
  if (!parsed) return c.json({ error: 'Invalid GitHub URL' }, 400);

  const [repo] = await db
    .insert(repositories)
    .values({
      workspaceId: c.get('workspaceId'),
      name: parsed.fullName,
      githubFullName: parsed.fullName,
      githubUrl,
      sourceType: 'manual_clone',
      status: 'pending',
    })
    .onConflictDoNothing()
    .returning();

  if (!repo) {
    return c.json({ error: 'Repository already exists in this workspace' }, 409);
  }

  try {
    await queueIngestion(repo.id, user.id);
  } catch (err) {
    c.get('log')?.error({ repositoryId: repo.id, message: (err as Error).message }, 'ingestion not queued');
    await markNotQueued(repo.id);
    return c.json({ error: NOT_QUEUED }, 503);
  }

  return c.json({ repository: repo }, 201);
});

// Re-embedding spends money, hence the tight limit.
const retryLimit = rateLimit({ name: 'retry-embedding', windowSeconds: 3600, maxRequests: 5 });

repos.post('/:id/retry-embedding', retryLimit, async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const repo = await findMemberRepo(user.id, id);

  if (!repo) return c.json({ error: 'Not found' }, 404);

  // A repository in use is embedded again where it stands: it stays 'ready' and searchable.
  if (repo.status === 'ready') {
    if (!repo.embedEnabled) return c.json({ error: 'Embeddings are turned off for this repository' }, 409);
    if (!repo.canReembed) return c.json({ error: 'Nothing to embed: every chunk has a vector of the current model' }, 409);
    // While a job with this id is unfinished, BullMQ drops another one.
    try {
      // Never synced: the worker ingests it again, which takes a token to clone with.
      const data = { repositoryId: repo.id, ...(!repo.lastSyncedAt && { userId: user.id }) };
      await withRedisDeadline(embedQueue.add('embed', data, { deduplication: { id: repo.id } }));
    } catch (err) {
      // The repository stays 'ready', so there is nothing to put back.
      c.get('log')?.error({ repositoryId: repo.id, message: (err as Error).message }, 'embedding not queued');
      return c.json({ error: NOT_QUEUED }, 503);
    }
    return c.json({ ok: true });
  }

  // Only a sync that finished sets lastSyncedAt. Without it the text is missing or
  // partial, and embedding it would call the repository ready: ingest again instead.
  const reingest = !repo.lastSyncedAt;

  // Conditional on 'failed', so that of two quick clicks only one queues a job.
  const [claimed] = await db.update(repositories)
    .set(reingest
      ? { status: 'pending', statusMessage: null, lastError: null }
      : { status: 'embedding', statusMessage: 'Retrying embedding...' })
    .where(and(eq(repositories.id, repo.id), eq(repositories.status, 'failed')))
    .returning({ id: repositories.id });
  if (!claimed) return c.json({ error: 'Repository is not in failed state' }, 409);

  try {
    if (reingest) await queueIngestion(repo.id, user.id);
    else await withRedisDeadline(embedQueue.add('embed', { repositoryId: repo.id }));
  } catch (err) {
    c.get('log')?.error({ repositoryId: repo.id, message: (err as Error).message }, 'retry not queued');
    await markNotQueued(repo.id);
    return c.json({ error: NOT_QUEUED }, 503);
  }

  return c.json({ ok: true });
});

// Lightweight status poll for the ingestion UI. Authorized via membership join,
// returns 404 (not 403) on no access to avoid leaking existence.
repos.get('/:id/status', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  if (!isUuid(id)) return c.json({ error: 'Not found' }, 404);

  const [row] = await db
    .select({
      status: repositories.status,
      statusMessage: repositories.statusMessage,
      fileCount: repositories.fileCount,
      chunkCount: repositories.chunkCount,
      // Stored through safeErrorMessage.
      lastError: repositories.lastError,
      canReembed,
      // canReembed is also false when embeddings are off, which is not the same as nothing missing.
      embedEnabled: repositories.embedEnabled,
    })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, id), eq(workspaceMembers.userId, user.id)))
    .limit(1);

  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

// The source pane reads what was indexed (documents, else chunks), never the disk.
// Counted apart, so that opening files never blocks the tree. One file is one request, and
// opening them by keyboard stays well under 5 a second.
const treeLimit = rateLimit({ name: 'tree', windowSeconds: 60, maxRequests: 60 });
const fileLimit = rateLimit({ name: 'files', windowSeconds: 60, maxRequests: 300 });
const MAX_FILE_LINES = 2000;

repos.get('/:id/tree', treeLimit, async (c) => {
  const source = await findSource(c.get('user').id, c.req.param('id'));
  if (!source) return c.json({ error: 'Not found' }, 404);
  const { repo, scope } = source;

  const files = await listIndexedFiles(scope, repo.id);

  return c.json({ files, commitSha: repo.lastSyncedCommitSha });
});

// A positive line number, the fallback when absent, or null when malformed.
function lineParam(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(n) && n >= 1 ? n : null;
}

repos.get('/:id/file', fileLimit, async (c) => {
  const source = await findSource(c.get('user').id, c.req.param('id'));
  if (!source) return c.json({ error: 'Not found' }, 404);
  const { repo, scope } = source;

  const path = c.req.query('path')?.replace(/\\/g, '/');
  // Postgres rejects a NUL byte with an error (a 500).
  if (!path || path.includes('\0')) return c.json({ error: 'path is required' }, 400);
  const start = lineParam(c.req.query('start'), 1);
  const requestedEnd = lineParam(c.req.query('end'), Number.MAX_SAFE_INTEGER);
  if (start === null || requestedEnd === null || requestedEnd < start) {
    return c.json({ error: 'start and end must be positive integers, with start <= end' }, 400);
  }

  const file = await readIndexedFile(scope, repo.id, path);
  if (!file) return c.json({ error: 'Not found' }, 404);

  // An empty file has no lines, but asking for it from the top is not an error.
  const { totalLines } = file;
  if (start > Math.max(totalLines, 1)) return c.json({ error: `start is past the last line (${totalLines})` }, 400);
  const wantedEnd = Math.min(requestedEnd, totalLines);
  const end = Math.min(wantedEnd, start + MAX_FILE_LINES - 1);

  const lines: { n: number; text: string }[] = [];
  const gaps: { start: number; end: number }[] = [];
  for (let n = start; n <= end; n++) {
    const text = file.lines.get(n);
    const gap = gaps.at(-1);
    if (text !== undefined) lines.push({ n, text });
    else if (gap?.end === n - 1) gap.end = n;
    else gaps.push({ start: n, end: n });
  }

  return c.json({
    path,
    lines,
    totalLines,
    start,
    end,
    gaps,
    truncated: end < wantedEnd,
    exact: file.exact,
    commitSha: repo.lastSyncedCommitSha,
  });
});

repos.get('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const repo = await findMemberRepo(user.id, id);

  if (!repo) return c.json({ error: 'Not found' }, 404);
  return c.json({ repository: repo });
});
