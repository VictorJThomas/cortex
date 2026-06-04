import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { db, repositories, workspaces, workspaceMembers, ingestionJobs, accounts, eq, and, sql } from '@cortex/db';
import { desc } from 'drizzle-orm';
import { ingestionQueue, embedQueue } from '@cortex/queue';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

export const repos = new Hono<AuthVariables>();
repos.use('*', requireAuth);

async function getUserWorkspace(userId: string) {
  const [result] = await db
    .select({ workspace: workspaces })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, userId))
    .limit(1);
  return result?.workspace;
}

function parseGithubUrl(url: string): { fullName: string; owner: string; repo: string } | null {
  const match = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/.*)?$/);
  if (!match) return null;
  return { fullName: `${match[1]}/${match[2]}`, owner: match[1], repo: match[2] };
}

repos.get('/', async (c) => {
  const user = c.get('user');
  const workspace = await getUserWorkspace(user.id);
  if (!workspace) return c.json({ repositories: [] });

  const rows = await db
    .select()
    .from(repositories)
    .where(eq(repositories.workspaceId, workspace.id))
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

  const workspace = await getUserWorkspace(user.id);
  if (!workspace) return c.json({ error: 'No workspace found' }, 400);

  const [repo] = await db
    .insert(repositories)
    .values({
      workspaceId: workspace.id,
      githubFullName: parsed.fullName,
      githubUrl,
      sourceType: 'manual_clone',
      status: 'pending',
    })
    .onConflictDoNothing({ target: [repositories.workspaceId, repositories.githubFullName] })
    .returning();

  if (!repo) {
    return c.json({ error: 'Repository already exists in this workspace' }, 409);
  }

  const [account] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'github')))
    .limit(1);

  const job = await ingestionQueue.add('ingest', {
    repositoryId: repo.id,
    githubUrl,
    githubFullName: parsed.fullName,
    accessToken: account?.access_token ?? undefined,
  });

  await db.insert(ingestionJobs).values({
    repositoryId: repo.id,
    bullJobId: job.id!,
    status: 'queued',
  });

  return c.json({ repository: repo }, 201);
});

repos.post('/:id/retry-embedding', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const workspace = await getUserWorkspace(user.id);
  if (!workspace) return c.json({ error: 'Not found' }, 404);

  const [repo] = await db
    .select()
    .from(repositories)
    .where(and(eq(repositories.id, id), eq(repositories.workspaceId, workspace.id)))
    .limit(1);

  if (!repo) return c.json({ error: 'Not found' }, 404);
  if (repo.status !== 'failed') return c.json({ error: 'Repository is not in failed state' }, 400);

  await db.update(repositories)
    .set({ status: 'embedding', statusMessage: 'Retrying embedding...' })
    .where(eq(repositories.id, id));

  await embedQueue.add('embed', { repositoryId: id });

  return c.json({ ok: true });
});

// Lightweight status poll for the ingestion UI. Authorized via membership join,
// returns 404 (not 403) on no access to avoid leaking existence.
repos.get('/:id/status', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  const [row] = await db
    .select({
      status: repositories.status,
      statusMessage: repositories.statusMessage,
      fileCount: repositories.fileCount,
      chunkCount: repositories.chunkCount,
    })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, id), eq(workspaceMembers.userId, user.id)))
    .limit(1);

  if (!row) return c.json({ error: 'Not found' }, 404);
  return c.json(row);
});

repos.get('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const workspace = await getUserWorkspace(user.id);
  if (!workspace) return c.json({ error: 'Not found' }, 404);

  const [repo] = await db
    .select()
    .from(repositories)
    .where(and(eq(repositories.id, id), eq(repositories.workspaceId, workspace.id)))
    .limit(1);

  if (!repo) return c.json({ error: 'Not found' }, 404);
  return c.json({ repository: repo });
});
