import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { retrieve, type Evidence, type RetrieveMode } from '@cortex/embeddings';
import { requireAuth, type AuthVariables } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import { findSource } from '../lib/source';

export const retrieveRoute = new Hono<AuthVariables>();
retrieveRoute.use('*', requireAuth);
retrieveRoute.use('*', rateLimit({ name: 'retrieve', windowSeconds: 60, maxRequests: 60 }));

const bodySchema = z.object({
  repositoryId: z.string().uuid(),
  query: z.string().min(1).max(1000),
  mode: z.enum(['vector', 'bm25', 'hybrid', 'full']).default('full'),
  topK: z.number().int().min(1).max(20).default(10),
  rerank: z.boolean().default(true),
});

// The score the chosen mode ranked by.
function toResult(e: Evidence, mode: RetrieveMode) {
  const { rerank, bm25, vector, rrf } = e.provenance;
  const channel = mode === 'vector' ? vector?.similarity : mode === 'bm25' ? bm25?.score : undefined;
  return {
    id: e.chunkId,
    repositoryId: e.sourceId,
    filePath: e.path,
    symbolName: e.symbol,
    symbolKind: e.symbolKind,
    startLine: e.startLine,
    endLine: e.endLine,
    content: e.content,
    tokenCount: e.tokenCount,
    score: rerank?.score ?? channel ?? rrf,
    provenance: e.provenance,
  };
}

retrieveRoute.post('/', zValidator('json', bodySchema), async (c) => {
  const user = c.get('user');
  const { repositoryId, query, mode, topK, rerank } = c.req.valid('json');

  const source = await findSource(user.id, repositoryId);
  if (!source) return c.json({ error: 'Repository not found' }, 404);
  const { repo, scope } = source;
  if (repo.status !== 'ready') {
    return c.json({ error: `Repository not ready (status: ${repo.status})` }, 422);
  }

  const t0 = Date.now();

  const { evidence, degraded } = await retrieve(scope, query, { mode, rerank: mode === 'full' && rerank, topK });

  const latencyMs = Date.now() - t0;

  return c.json({ results: evidence.map((e) => toResult(e, mode)), latencyMs, mode, query, degraded });
});
