import { Hono } from 'hono';
import { db, evalRuns, evalResults, evalExamples, evalDatasets, repositories, workspaceMembers, eq, and, desc } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const evalsRoute = new Hono<AuthVariables>();
evalsRoute.use('*', requireAuth);

evalsRoute.get('/runs', async (c) => {
  const user = c.get('user');
  const repoId = c.req.query('repositoryId');
  // Scope to runs whose repo lives in a workspace the caller belongs to.
  const membership = eq(workspaceMembers.userId, user.id);
  const rows = await db.select({ run: evalRuns, dataset: evalDatasets, repo: repositories })
    .from(evalRuns)
    .innerJoin(evalDatasets, eq(evalRuns.datasetId, evalDatasets.id))
    .innerJoin(repositories, eq(evalDatasets.repositoryId, repositories.id))
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(repoId ? and(membership, eq(evalDatasets.repositoryId, repoId)) : membership)
    .orderBy(desc(evalRuns.startedAt))
    .limit(50);
  return c.json({ runs: rows });
});

evalsRoute.get('/runs/:id', async (c) => {
  const user = c.get('user');
  // Resolve the run only if the caller is a member of its repo's workspace.
  const [row] = await db.select({ run: evalRuns })
    .from(evalRuns)
    .innerJoin(evalDatasets, eq(evalRuns.datasetId, evalDatasets.id))
    .innerJoin(repositories, eq(evalDatasets.repositoryId, repositories.id))
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(evalRuns.id, c.req.param('id')), eq(workspaceMembers.userId, user.id)))
    .limit(1);
  if (!row) return c.json({ error: 'Not found' }, 404);
  const results = await db.select({ result: evalResults, example: evalExamples })
    .from(evalResults)
    .innerJoin(evalExamples, eq(evalResults.exampleId, evalExamples.id))
    .where(eq(evalResults.runId, row.run.id))
    .orderBy(evalResults.createdAt);
  return c.json({ run: row.run, results });
});
