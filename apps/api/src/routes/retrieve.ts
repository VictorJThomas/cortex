import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { db, repositories, workspaceMembers, eq, and } from '@cortex/db';
import { retrieve, vectorSearch, ftsSearch, hybridSearch, VoyageClient } from '@cortex/embeddings';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

const voyage = new VoyageClient(process.env.VOYAGE_API_KEY!);

export const retrieveRoute = new Hono<AuthVariables>();
retrieveRoute.use('*', requireAuth);
retrieveRoute.use('*', rateLimit({ name: 'retrieve', windowSeconds: 60, maxRequests: 60 }));

const bodySchema = z.object({
  repositoryId: z.string().uuid(),
  query: z.string().min(1).max(1000),
  mode: z.enum(['vector', 'fts', 'hybrid', 'full']).default('full'),
  topK: z.number().int().min(1).max(20).default(10),
  rerank: z.boolean().default(true),
});

retrieveRoute.post('/', zValidator('json', bodySchema), async (c) => {
  const user = c.get('user');
  const { repositoryId, query, mode, topK, rerank } = c.req.valid('json');

  // Verify repo exists and user is a workspace member
  const [row] = await db
    .select({ repoId: repositories.id, status: repositories.status })
    .from(repositories)
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(repositories.id, repositoryId), eq(workspaceMembers.userId, user.id)))
    .limit(1);

  if (!row) return c.json({ error: 'Repository not found' }, 404);
  if (row.status !== 'ready') {
    return c.json({ error: `Repository not ready (status: ${row.status})` }, 422);
  }

  const t0 = Date.now();

  const results = await retrieve(repositoryId, query, {
    mode,
    rerank,
    rerankTopK: topK,
    topK: 20,
  });

  const latencyMs = Date.now() - t0;

  return c.json({ results, latencyMs, mode, query });
});
