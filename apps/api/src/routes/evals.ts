import { Hono } from 'hono';
import { db, evalRuns, evalResults, evalExamples, evalDatasets, repositories, workspaceMembers, eq, and, desc } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { isUuid } from '../lib/ids';
import { rateLimit } from '../middleware/rate-limit';

export const evalsRoute = new Hono<AuthVariables>();
evalsRoute.use('*', requireAuth);

/** The run, only if the caller is a member of its repository's workspace. */
async function findRun(userId: string, runId: string) {
  if (!isUuid(runId)) return undefined;
  const [row] = await db.select({ run: evalRuns, repo: repositories })
    .from(evalRuns)
    .innerJoin(evalDatasets, eq(evalRuns.datasetId, evalDatasets.id))
    .innerJoin(repositories, eq(evalDatasets.repositoryId, repositories.id))
    .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
    .where(and(eq(evalRuns.id, runId), eq(workspaceMembers.userId, userId)))
    .limit(1);
  return row;
}

evalsRoute.get('/runs', async (c) => {
  const user = c.get('user');
  const repoId = c.req.query('repositoryId');
  // Scope to runs whose repo lives in a workspace the caller belongs to.
  const membership = eq(workspaceMembers.userId, user.id);
  if (repoId) {
    const [member] = isUuid(repoId)
      ? await db.select({ id: repositories.id })
          .from(repositories)
          .innerJoin(workspaceMembers, eq(repositories.workspaceId, workspaceMembers.workspaceId))
          .where(and(eq(repositories.id, repoId), membership))
          .limit(1)
      : [];
    if (!member) return c.json({ error: 'Not found' }, 404);
  }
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

/** Only what names the repository and links into it. */
function repositoryOf({ id, name, githubFullName, defaultBranch }: typeof repositories.$inferSelect) {
  return { id, name, githubFullName, defaultBranch };
}

// Answers and traces stay out: with 50 questions they are megabytes, and the table
// shows none of them. One question's are served below.
evalsRoute.get('/runs/:id', async (c) => {
  const row = await findRun(c.get('user').id, c.req.param('id'));
  if (!row) return c.json({ error: 'Not found' }, 404);
  const results = await db.select({
    result: {
      id: evalResults.id,
      retrievalMetrics: evalResults.retrievalMetrics,
      judgeScores: evalResults.judgeScores,
      latencyMs: evalResults.latencyMs,
      costUsd: evalResults.costUsd,
    },
    example: { id: evalExamples.id, question: evalExamples.question, difficulty: evalExamples.difficulty },
  })
    .from(evalResults)
    .innerJoin(evalExamples, eq(evalResults.exampleId, evalExamples.id))
    .where(eq(evalResults.runId, row.run.id))
    // A retrieval run inserts every result at once, so the time alone does not order them.
    .orderBy(evalResults.createdAt, evalExamples.createdAt, evalResults.id);
  return c.json({ run: row.run, repository: repositoryOf(row.repo), results });
});

const resultLimit = rateLimit({ name: 'eval-result', windowSeconds: 60, maxRequests: 120 });

evalsRoute.get('/runs/:id/results/:resultId', resultLimit, async (c) => {
  const row = await findRun(c.get('user').id, c.req.param('id'));
  const resultId = c.req.param('resultId');
  if (!row || !isUuid(resultId)) return c.json({ error: 'Not found' }, 404);
  const [found] = await db.select({ result: evalResults, example: evalExamples })
    .from(evalResults)
    .innerJoin(evalExamples, eq(evalResults.exampleId, evalExamples.id))
    .where(and(eq(evalResults.id, resultId), eq(evalResults.runId, row.run.id)))
    .limit(1);
  if (!found) return c.json({ error: 'Not found' }, 404);
  return c.json({ run: row.run, ...found, repository: repositoryOf(row.repo) });
});
