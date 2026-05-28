import { db, chunks, sql } from '@cortex/db';
import { VoyageClient } from './voyage';

export interface RetrievedChunk {
  id: string;
  repositoryId: string;
  filePath: string;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  content: string;
  tokenCount: number | null;
  score: number;
}

export interface HybridOptions {
  k?: number;       // RRF k constant, default 60
  topK?: number;    // candidates per strategy before fusion, default 20
}

export interface RetrieveOptions extends HybridOptions {
  mode?: 'vector' | 'fts' | 'hybrid' | 'full';
  rerank?: boolean;
  rerankTopK?: number;  // final results after rerank, default 5
}

type RawChunkRow = {
  id: string;
  repository_id: string;
  file_path: string;
  symbol_name: string | null;
  symbol_kind: string | null;
  start_line: number;
  end_line: number;
  content: string;
  token_count: number | null;
  score: number;
};

export async function vectorSearch(
  repositoryId: string,
  embedding: number[],
  topK = 20,
): Promise<RetrievedChunk[]> {
  const vec = `[${embedding.join(',')}]`;
  const rows = (await db.execute(sql`
    SELECT
      id,
      repository_id,
      file_path,
      symbol_name,
      symbol_kind,
      start_line,
      end_line,
      content,
      token_count,
      1 - (embedding <=> ${vec}::vector) AS score
    FROM chunks
    WHERE repository_id = ${repositoryId}::uuid
      AND embedding IS NOT NULL
    ORDER BY embedding <=> ${vec}::vector
    LIMIT ${topK}
  `)) as unknown as RawChunkRow[];

  return rows.map(rowToChunk);
}

export async function ftsSearch(
  repositoryId: string,
  query: string,
  topK = 20,
): Promise<RetrievedChunk[]> {
  const rows = (await db.execute(sql`
    SELECT
      id,
      repository_id,
      file_path,
      symbol_name,
      symbol_kind,
      start_line,
      end_line,
      content,
      token_count,
      ts_rank_cd(fts_vector, websearch_to_tsquery('english', ${query})) AS score
    FROM chunks
    WHERE repository_id = ${repositoryId}::uuid
      AND fts_vector @@ websearch_to_tsquery('english', ${query})
    ORDER BY score DESC
    LIMIT ${topK}
  `)) as unknown as RawChunkRow[];

  return rows.map(rowToChunk);
}

export function hybridSearch(
  vectorResults: RetrievedChunk[],
  ftsResults: RetrievedChunk[],
  k = 60,
): RetrievedChunk[] {
  const scores = new Map<string, number>();
  const byId = new Map<string, RetrievedChunk>();

  for (let i = 0; i < vectorResults.length; i++) {
    const chunk = vectorResults[i];
    byId.set(chunk.id, chunk);
    scores.set(chunk.id, (scores.get(chunk.id) ?? 0) + 1 / (k + i + 1));
  }

  for (let i = 0; i < ftsResults.length; i++) {
    const chunk = ftsResults[i];
    byId.set(chunk.id, chunk);
    scores.set(chunk.id, (scores.get(chunk.id) ?? 0) + 1 / (k + i + 1));
  }

  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id, score]) => ({ ...byId.get(id)!, score }));
}

export async function retrieve(
  repositoryId: string,
  query: string,
  options: RetrieveOptions = {},
): Promise<RetrievedChunk[]> {
  const {
    mode = 'full',
    rerank = true,
    rerankTopK = 5,
    topK = 20,
    k = 60,
  } = options;

  const voyage = new VoyageClient(process.env.VOYAGE_API_KEY!);

  let candidates: RetrievedChunk[];

  if (mode === 'fts') {
    candidates = await ftsSearch(repositoryId, query, topK);
  } else if (mode === 'vector') {
    const [embedding] = await voyage.embed([query], 'query');
    candidates = await vectorSearch(repositoryId, embedding, topK);
  } else {
    // hybrid or full — run both in parallel
    const [embedding] = await voyage.embed([query], 'query');
    const [vecResults, ftsResults] = await Promise.all([
      vectorSearch(repositoryId, embedding, topK),
      ftsSearch(repositoryId, query, topK),
    ]);
    candidates = hybridSearch(vecResults, ftsResults, k);
  }

  if (!rerank || mode === 'fts' || mode === 'vector') {
    return candidates.slice(0, rerankTopK);
  }

  // Cross-encoder rerank: narrow top-20 → top-5
  const top20 = candidates.slice(0, 20);
  const reranked = await voyage.rerank(query, top20.map((c) => c.content), rerankTopK);

  return reranked.map((r) => ({ ...top20[r.index], score: r.score }));
}

function rowToChunk(row: RawChunkRow): RetrievedChunk {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    filePath: row.file_path,
    symbolName: row.symbol_name,
    symbolKind: row.symbol_kind,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    content: row.content,
    tokenCount: row.token_count != null ? Number(row.token_count) : null,
    score: Number(row.score),
  };
}
