/**
 * Scoped retrieval: BM25 and exact vector search over the sources of a Scope,
 * fused with RRF and optionally reranked. The source filter is part of every
 * query that selects candidates, never applied to results.
 */
import { db, chunks, sql, eq, and, inArray, assertScope, type Scope } from '@cortex/db';
import { createLogger, type Logger } from '@cortex/shared/logger';
import { EMBED_MODEL } from '@cortex/shared/voyage-models';
import { createIndexCache, search, type SourceIndex } from './bm25';
import { fusedOrder, withReranked } from './rank';
import { VoyageClient, VoyageError, type VoyageUsage } from './voyage';

/** bm25 and vector are one channel; hybrid and full are both. fts is the Postgres baseline of the evals. */
export const RETRIEVE_MODES = ['bm25', 'vector', 'hybrid', 'full', 'fts'] as const;
export type RetrieveMode = (typeof RETRIEVE_MODES)[number];

export type Voyage = Pick<VoyageClient, 'embed' | 'rerank'>;

export type RetrieveOptions = {
  mode?: RetrieveMode; // default 'full'
  topK?: number; // results returned, default 5
  candidates?: number; // per channel, and into the rerank, default 40
  rrfK?: number; // default 60
  rerank?: boolean; // default: only in 'full'
  voyage?: Voyage | null; // default: from VOYAGE_API_KEY; null means none
  budgetMs?: number; // for all Voyage calls of this search, default 8000
  patient?: boolean; // for evals: no budget, and a recent failure does not skip Voyage
  /**
   * Called before each call to Voyage, which may be billed. What it returns is told the usage of
   * every request the call sends; a call that reports none has a cost that is not known.
   */
  onVoyageCall?: () => (usage: VoyageUsage) => void;
  path?: (file: string, sourceId: string) => boolean; // only these files are candidates, in every channel
  /** Asked before each rerank request: a search takes seconds, and what is allowed may change. */
  current?: CurrentRule;
  /** For benchmarks: searches vectors the caller holds, in place of the stored ones. */
  vectorSearch?: VectorSearch;
};

/** What may be read, and which sources may be sent to Voyage, as of the moment it is called. */
export type CurrentRule = () => {
  read: (file: string, sourceId: string) => boolean;
  send: (sourceId: string) => boolean;
};

/** Best first, over the given sources: those of the scope that may be sent to Voyage. */
export type VectorSearch = (sourceIds: string[], embedding: number[], limit: number) => Hit[];

export type Evidence = {
  chunkId: string;
  sourceId: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  symbol: string | null;
  symbolKind: string | null;
  part: number;
  /** The line was too long for one chunk: this is a piece of it, whichever other pieces were found. */
  cut: boolean;
  /** Place in this result list, from 1. */
  position: number;
  tokenCount: number | null;
  provenance: {
    bm25?: { rank: number; score: number; terms: string[] };
    vector?: { rank: number; similarity: number };
    fts?: { rank: number; score: number };
    rrf: number;
    rerank?: { rank: number; score: number };
  };
};

export type Retrieval = { evidence: Evidence[]; degraded: string[] };

export const BM25_CACHE_BYTES = 256 * 1024 * 1024;
const CANDIDATES = 40;
const RRF_K = 60;
// A search waits for the provider, so it gives up sooner than indexing does.
const SEARCH_LIMITS = { timeoutMs: 5000, retries: 1 };
const VOYAGE_BUDGET_MS = 8000;
// How long searches leave a provider alone after it failed to answer.
const VOYAGE_SKIP_MS = 60_000;

const NO_EMBEDDING = 'semantic search unavailable: keyword results only';
const NO_VECTORS = 'semantic search unavailable: nothing in scope has embeddings';
const NO_RERANK = 'rerank unavailable: results are in fused order';
const EMBEDDINGS_OFF = 'semantic search unavailable: embeddings are disabled for every source in scope';
const RERANK_OFF = 'rerank skipped: a source in scope has embeddings disabled; results are in fused order';
const PARTIAL_RERANK = 'rerank is partial: sources with embeddings disabled are not reranked and keep their fused places';
const PARTIAL_VECTORS = 'semantic search is partial: some chunks have no embedding';
const VOYAGE_SKIPPED = 'Voyage skipped: it failed to answer less than a minute ago';

let logger: Logger | undefined;
let keyReported = false;
let skipVoyageUntil = 0;

const cache = createIndexCache(BM25_CACHE_BYTES, (sourceId, bytes) => {
  (logger ??= createLogger('retrieval'))
    .warn({ sourceId, bytes, limit: BM25_CACHE_BYTES }, 'BM25 index is over the cache limit: rebuilt on every search');
});

/** A timeout, a network failure or a server error: asking again soon would only wait again. */
function unreachable(err: unknown): boolean {
  if (err instanceof VoyageError) return err.status >= 500;
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || (err instanceof TypeError && /fetch failed|terminated/.test(err.message));
}

/** The Voyage calls of one search: one time budget for all of them, and the skip after a failure. */
function voyageCalls(patient: boolean, budgetMs: number, onCall?: RetrieveOptions['onVoyageCall']) {
  let left = budgetMs;
  return {
    skipped: () => !patient && Date.now() < skipVoyageUntil,
    async run<T>(call: (onUsage?: (usage: VoyageUsage) => void) => Promise<T>): Promise<T> {
      const onUsage = onCall?.();
      if (patient) return call(onUsage);
      const started = performance.now();
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          call(onUsage),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new DOMException('Voyage budget spent', 'TimeoutError')), Math.max(left, 0));
          }),
        ]);
      } catch (err) {
        if (unreachable(err)) skipVoyageUntil = Date.now() + VOYAGE_SKIP_MS;
        throw err;
      } finally {
        clearTimeout(timer);
        left -= performance.now() - started;
      }
    },
  };
}
type VoyageCalls = ReturnType<typeof voyageCalls>;

/** Logs the status and type of a failure only: a provider body may quote the request. */
function report(stage: 'embed' | 'rerank', err: unknown) {
  logger ??= createLogger('retrieval');
  const status = err instanceof VoyageError ? err.status : undefined;
  if (status === 401 || status === 403) {
    if (!keyReported) logger.error({ stage, status }, 'Voyage rejected the API key: check VOYAGE_API_KEY');
    keyReported = true;
    return;
  }
  logger.warn({ stage, status, errType: err instanceof Error ? err.name : typeof err }, 'Voyage call failed');
}

function defaultVoyage(): Voyage | null {
  const key = process.env.VOYAGE_API_KEY;
  if (key) return new VoyageClient(key, SEARCH_LIMITS);
  if (!keyReported) (logger ??= createLogger('retrieval')).warn('VOYAGE_API_KEY is not set');
  keyReported = true;
  return null;
}

const inScope = (scope: Scope) => inArray(chunks.repositoryId, [...scope.sourceIds]);
const uuidArray = (ids: readonly string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
const idArray = (scope: Scope) => uuidArray(scope.sourceIds);

type Hit = { id: string; score: number; terms?: string[] };

/**
 * One index per source. The version comes from the chunks: an edit replaces them, so the
 * newest created_at moves, and a delete changes the count. A sync that changes nothing
 * leaves both alone.
 */
async function sourceIndexes(scope: Scope): Promise<SourceIndex[]> {
  const sources = await db
    .select({
      id: chunks.repositoryId,
      // As text, so that no precision is lost on the way.
      version: sql<string>`count(*)::text || '|' || max(${chunks.createdAt})::text`,
    })
    .from(chunks)
    .where(inScope(scope))
    .groupBy(chunks.repositoryId);

  return Promise.all(sources.map((source) =>
    cache.get(source.id, source.version, () =>
      db
        .select({ id: chunks.id, content: chunks.content, symbol: chunks.symbolName, path: chunks.filePath })
        .from(chunks)
        .where(eq(chunks.repositoryId, source.id)))));
}

/** The chunks of the scope whose file passes the filter; null without one. */
async function chunkIdsIn(scope: Scope, path: RetrieveOptions['path']): Promise<string[] | null> {
  if (!path) return null;
  const rows = await db.select({ id: chunks.id, file: chunks.filePath, sourceId: chunks.repositoryId })
    .from(chunks).where(inScope(scope));
  return rows.filter((row) => path(row.file, row.sourceId)).map((row) => row.id);
}

const only = (ids: string[] | null) => (ids ? sql`AND id = ANY(${uuidArray(ids)})` : sql``);

async function bm25Channel(scope: Scope, query: string, limit: number, ids: string[] | null): Promise<Hit[]> {
  const indexes = await sourceIndexes(scope);
  if (!ids) return search(indexes, query, limit);
  // Filtered before the cut: a good match in a wanted file must not be lost to better ones elsewhere.
  const wanted = new Set(ids);
  return search(indexes, query, Infinity).filter((hit) => wanted.has(hit.id)).slice(0, limit);
}

async function ftsChannel(scope: Scope, query: string, limit: number, ids: string[] | null): Promise<Hit[]> {
  const rows = await db.execute<Hit>(sql`
    SELECT id, ts_rank_cd(fts_vector, websearch_to_tsquery('english', ${query})) AS score
    FROM chunks
    WHERE repository_id = ANY(${idArray(scope)}) ${only(ids)}
      AND fts_vector @@ websearch_to_tsquery('english', ${query})
    ORDER BY score DESC, id
    LIMIT ${limit}
  `);
  return [...rows];
}

/** Which sources may be sent to Voyage (embed_enabled), and which of those have vectors. */
type Sources = { id: string; enabled: boolean; vectors: boolean; missing: boolean }[];

async function sourceStates(scope: Scope, ids: string[] | null): Promise<Sources> {
  const rows = await db.execute<Sources[number]>(sql`
    SELECT r.id, r.embed_enabled AS enabled,
      r.embed_enabled AND EXISTS (
        SELECT 1 FROM chunks c WHERE c.repository_id = r.id AND c.embedding IS NOT NULL AND c.embed_model = ${EMBED_MODEL} ${only(ids)}
      ) AS vectors,
      r.embed_enabled AND EXISTS (
        SELECT 1 FROM chunks c WHERE c.repository_id = r.id ${only(ids)}
          AND (c.embedding IS NULL OR c.embed_model IS DISTINCT FROM ${EMBED_MODEL})
      ) AS missing
    FROM repositories r
    WHERE r.workspace_id = ${scope.workspaceId} AND r.id = ANY(${idArray(scope)})
  `);
  return [...rows];
}

/** Null when there is no semantic search for this query; the reason goes into `degraded`. */
async function vectorChannel(
  sources: Sources, query: string, limit: number, voyage: Voyage | null, calls: VoyageCalls, degraded: string[],
  ids: string[] | null, held?: VectorSearch,
): Promise<Hit[] | null> {
  if (!sources.some((s) => s.enabled)) {
    degraded.push(EMBEDDINGS_OFF);
    return null;
  }
  // Disabled sources may still have vectors from before the switch; they are not searched.
  const searchable = sources.filter((s) => (held ? s.enabled : s.vectors)).map((s) => s.id);
  if (searchable.length === 0) {
    degraded.push(NO_VECTORS);
    return null;
  }

  let embedding: number[] | undefined;
  if (voyage && calls.skipped()) {
    degraded.push(VOYAGE_SKIPPED);
  } else if (voyage) {
    try {
      [embedding] = await calls.run((onUsage) => voyage.embed([query], 'query', { onUsage }));
    } catch (err) {
      report('embed', err);
    }
  }
  if (!embedding) {
    degraded.push(NO_EMBEDDING);
    return null;
  }

  if (held) {
    // `path` holds for these too, and is applied before the cut, as for keywords.
    const wanted = ids && new Set(ids);
    return held(searchable, embedding, wanted ? Infinity : limit)
      .filter((hit) => !wanted || wanted.has(hit.id)).slice(0, limit);
  }
  if (sources.some((s) => s.missing)) degraded.push(PARTIAL_VECTORS);

  // Materialized, so the scope is selected first and the ordering is exact (ADR-009).
  const rows = await db.execute<Hit>(sql`
    WITH s AS MATERIALIZED (
      SELECT id, embedding FROM chunks
      WHERE repository_id = ANY(${uuidArray(searchable)}) AND embedding IS NOT NULL
        AND embed_model = ${EMBED_MODEL} ${only(ids)}
    )
    SELECT id, 1 - (embedding <=> ${`[${embedding.join(',')}]`}::vector) AS score
    FROM s
    ORDER BY embedding <=> ${`[${embedding.join(',')}]`}::vector, id
    LIMIT ${limit}
  `);
  return [...rows];
}

type Channel = 'bm25' | 'vector' | 'fts';

/** Reads the candidates and fuses their ranks. */
async function fuse(scope: Scope, channels: [Channel, Hit[]][], k: number): Promise<Evidence[]> {
  const ids = [...new Set(channels.flatMap(([, hits]) => hits.map((h) => h.id)))];
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      chunkId: chunks.id, sourceId: chunks.repositoryId, path: chunks.filePath,
      startLine: chunks.startLine, endLine: chunks.endLine, content: chunks.content,
      symbol: chunks.symbolName, symbolKind: chunks.symbolKind, part: chunks.part, tokenCount: chunks.tokenCount,
      // Parts share their start line, so the unique index on it answers this inside the same query.
      // The inner columns are spelled out: drizzle would print them without a table name.
      cut: sql<boolean>`${chunks.part} > 0 OR EXISTS (
        SELECT 1 FROM chunks other
        WHERE other.repository_id = chunks.repository_id AND other.file_path = chunks.file_path
          AND other.start_line = chunks.start_line AND other.part > 0)`,
    })
    .from(chunks)
    .where(and(inScope(scope), inArray(chunks.id, ids)));
  const found = new Map<string, Evidence>(rows.map((row) => [row.chunkId, { ...row, position: 0, provenance: { rrf: 0 } }]));

  for (const [channel, hits] of channels) {
    // A cached index can name a chunk that is gone, so ranks count the ones that still exist.
    let rank = 0;
    for (const hit of hits) {
      const item = found.get(hit.id);
      if (!item) continue;
      rank++;
      item.provenance.rrf += 1 / (k + rank);
      if (channel === 'bm25') item.provenance.bm25 = { rank, score: hit.score, terms: hit.terms ?? [] };
      else if (channel === 'vector') item.provenance.vector = { rank, similarity: hit.score };
      else item.provenance.fts = { rank, score: hit.score };
    }
  }

  return [...found.values()].sort(fusedOrder);
}

/** One distinct candidate with a score for each result asked for. */
function usable(ranked: { index: number; score: number }[], wanted: number, pool: number): boolean {
  return ranked.length === wanted
    && new Set(ranked.map((r) => r.index)).size === wanted
    && ranked.every((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < pool && Number.isFinite(r.score));
}

export async function retrieve(scope: Scope, text: string, options: RetrieveOptions = {}): Promise<Retrieval> {
  const { mode = 'full', topK = 5, candidates = CANDIDATES, rrfK = RRF_K, rerank = mode === 'full' } = options;
  assertScope(scope);
  if (!RETRIEVE_MODES.includes(mode)) {
    throw new Error(`Unknown retrieval mode "${mode}". Valid modes: ${RETRIEVE_MODES.join(', ')}`);
  }
  // Postgres rejects a NUL byte.
  const query = text.replaceAll('\0', '');
  const degraded: string[] = [];
  if (scope.sourceIds.length === 0) return { evidence: [], degraded };
  const voyage = options.voyage === undefined ? defaultVoyage() : options.voyage;

  const semantic = mode === 'vector' || mode === 'hybrid' || mode === 'full';
  const keyword = mode === 'bm25' || mode === 'hybrid' || mode === 'full';
  const calls = voyageCalls(options.patient ?? false, options.budgetMs ?? VOYAGE_BUDGET_MS, options.onVoyageCall);

  const ids = await chunkIdsIn(scope, options.path);
  // Nothing to search, so nothing is sent either.
  if (ids?.length === 0) return { evidence: [], degraded };
  // Read before anything can be sent to Voyage.
  const sources = semantic || rerank ? await sourceStates(scope, ids) : [];
  const [vector, bm25, fts] = await Promise.all([
    semantic ? vectorChannel(sources, query, candidates, voyage, calls, degraded, ids, options.vectorSearch) : null,
    keyword ? bm25Channel(scope, query, candidates, ids) : null,
    mode === 'fts' ? ftsChannel(scope, query, candidates, ids) : null,
  ]);

  const channels: [Channel, Hit[]][] = [];
  // Keyword search stands in for a vector search that could not run.
  const lexical = bm25 ?? (semantic && !vector ? await bm25Channel(scope, query, candidates, ids) : null);
  if (lexical) channels.push(['bm25', lexical]);
  if (vector) channels.push(['vector', vector]);
  if (fts) channels.push(['fts', fts]);
  const fused = await fuse(scope, channels, rrfK);

  const placed = (list: Evidence[]) => list.map((item, i) => ({ ...item, position: i + 1 }));
  // Asked at every exit: the config may have been edited while a request was under way.
  const stillReadable = (list: Evidence[]) => {
    const rule = options.current?.();
    return rule ? list.filter((e) => rule.read(e.path, e.sourceId)) : list;
  };
  const unranked = () => ({ evidence: placed(stillReadable(fused).slice(0, topK)), degraded });
  if (!rerank || fused.length === 0) return unranked();
  const now = options.current?.();
  const readable = now ? fused.filter((e) => now.read(e.path, e.sourceId)) : fused;
  // Only text of enabled sources is ever sent.
  const enabled = new Set(sources.filter((s) => s.enabled).map((s) => s.id));
  if (enabled.size === 0) {
    degraded.push(RERANK_OFF);
    return unranked();
  }
  // A provider that just failed to embed the query is not asked again.
  if (degraded.includes(NO_EMBEDDING)) return unranked();

  const isEnabled = (e: Evidence) => enabled.has(e.sourceId) && (now?.send(e.sourceId) ?? true);
  const pool = readable.slice(0, candidates);
  const page = pool.slice(0, topK);
  const places = page.filter(isEnabled).length;
  if (places === 0) return unranked();
  const sendable = pool.filter(isEnabled);
  if (voyage && calls.skipped()) {
    degraded.push(VOYAGE_SKIPPED);
  } else if (voyage) {
    try {
      // Asked again before a retry.
      const beforeRequest = async () => {
        const latest = options.current?.();
        if (latest && !sendable.every((e) => latest.read(e.path, e.sourceId) && latest.send(e.sourceId))) {
          throw new Error('The config no longer allows a text of the request');
        }
      };
      const ranked = await calls.run((onUsage) =>
        voyage.rerank(query, sendable.map((e) => e.content), places, { onUsage, beforeRequest }));
      if (!usable(ranked, places, sendable.length)) throw new Error('Unusable rerank reply');
      const reranked = [...ranked].sort((a, b) => b.score - a.score || a.index - b.index).map(({ index, score }, i) => {
        const item = sendable[index];
        return { ...item, provenance: { ...item.provenance, rerank: { rank: i + 1, score } } };
      });
      if (enabled.size < sources.length) degraded.push(PARTIAL_RERANK);
      return { evidence: placed(stillReadable(withReranked(page, isEnabled, reranked))), degraded };
    } catch (err) {
      report('rerank', err);
    }
  }
  degraded.push(NO_RERANK);
  return unranked();
}
