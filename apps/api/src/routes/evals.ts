import { Hono } from 'hono';
import { db, evalRuns, evalResults, evalExamples, evalDatasets, repositories, eq, desc } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const evalsRoute = new Hono<AuthVariables>();
evalsRoute.use('*', requireAuth);

evalsRoute.get('/runs', async (c) => {
  const repoId = c.req.query('repositoryId');
  const rows = await db.select({ run: evalRuns, dataset: evalDatasets, repo: repositories })
    .from(evalRuns)
    .innerJoin(evalDatasets, eq(evalRuns.datasetId, evalDatasets.id))
    .innerJoin(repositories, eq(evalDatasets.repositoryId, repositories.id))
    .where(repoId ? eq(evalDatasets.repositoryId, repoId) : undefined)
    .orderBy(desc(evalRuns.startedAt))
    .limit(50);
  return c.json({ runs: rows });
});

evalsRoute.get('/runs/:id', async (c) => {
  const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, c.req.param('id'))).limit(1);
  if (!run) return c.json({ error: 'Not found' }, 404);
  const results = await db.select({ result: evalResults, example: evalExamples })
    .from(evalResults)
    .innerJoin(evalExamples, eq(evalResults.exampleId, evalExamples.id))
    .where(eq(evalResults.runId, run.id))
    .orderBy(evalResults.createdAt);
  return c.json({ run, results });
});
