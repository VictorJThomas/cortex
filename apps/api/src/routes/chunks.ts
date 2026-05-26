import { Hono } from 'hono';
import { db, chunks, eq, sql } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';

export const chunksRoute = new Hono<AuthVariables>();
chunksRoute.use('*', requireAuth);

chunksRoute.get('/:repositoryId', async (c) => {
  const repositoryId = c.req.param('repositoryId');
  const page = Number(c.req.query('page') ?? '0');
  const limit = 50;

  const rows = await db
    .select({
      id: chunks.id,
      filePath: chunks.filePath,
      symbolName: chunks.symbolName,
      symbolKind: chunks.symbolKind,
      startLine: chunks.startLine,
      endLine: chunks.endLine,
      tokenCount: chunks.tokenCount,
      preview: sql<string>`substring(${chunks.content}, 1, 200)`,
    })
    .from(chunks)
    .where(eq(chunks.repositoryId, repositoryId))
    .limit(limit)
    .offset(page * limit);

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(chunks)
    .where(eq(chunks.repositoryId, repositoryId));

  return c.json({ chunks: rows, total: count, page, limit });
});
