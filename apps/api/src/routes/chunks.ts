import { Hono } from 'hono';
import { db, chunks, and, inArray, sql } from '@cortex/db';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { isUuid } from '../lib/ids';
import { findSource } from '../lib/source';

export const chunksRoute = new Hono<AuthVariables>();
chunksRoute.use('*', requireAuth);

const chunkLimit = rateLimit({ name: 'chunks', windowSeconds: 60, maxRequests: 120 });

chunksRoute.get('/:repositoryId', chunkLimit, async (c) => {
  const repositoryId = c.req.param('repositoryId');
  const rawPage = c.req.query('page') ?? '0';
  const page = Number(rawPage);
  // One file's chunks come in line order, enough at once to mark the whole file.
  const path = c.req.query('path')?.replace(/\\/g, '/');
  const limit = path === undefined ? 50 : 2000;
  if (!isUuid(repositoryId)) return c.json({ error: 'Not found' }, 404);
  if (!/^\d+$/.test(rawPage) || !Number.isSafeInteger(page * limit)) {
    return c.json({ error: 'page must be a non-negative integer' }, 400);
  }
  // Postgres rejects a NUL byte with an error (a 500).
  if (path?.includes('\0')) return c.json({ error: 'path must not contain a NUL byte' }, 400);

  const source = await findSource(c.get('user').id, repositoryId);
  if (!source) return c.json({ error: 'Not found' }, 404);
  const where = and(
    inArray(chunks.repositoryId, [...source.scope.sourceIds]),
    // Older rows may be stored with backslashes.
    path === undefined ? undefined : sql`replace(${chunks.filePath}, chr(92), '/') = ${path}`,
  );

  const query = db
    .select({
      id: chunks.id,
      filePath: chunks.filePath,
      symbolName: chunks.symbolName,
      symbolKind: chunks.symbolKind,
      startLine: chunks.startLine,
      endLine: chunks.endLine,
      tokenCount: chunks.tokenCount,
      // For the list of all chunks. Marking one file's lines needs no text.
      ...(path === undefined && { preview: sql<string>`substring(${chunks.content}, 1, 200)` }),
    })
    .from(chunks)
    .where(where)
    .$dynamic();
  const rows = await (path === undefined ? query : query.orderBy(chunks.startLine, chunks.part))
    .limit(limit)
    .offset(page * limit);

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(chunks)
    .where(where);

  return c.json({ chunks: rows, total: count, page, limit });
});
