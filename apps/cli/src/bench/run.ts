// The retrieval benchmark (T18): the development questions under each configuration, searched
// with retrieve() and scored with the metrics of packages/evals.
import { assemble, loadPackInfo, REUSE, type Strategy } from '@cortex/context';
import { db, chunks, inArray, resolveScope, sql } from '@cortex/db';
import { retrieve, type CurrentRule, type RetrieveMode, type VectorSearch, type Voyage } from '@cortex/embeddings';
import { aggregateRetrievalMetrics, computeRetrievalMetrics, type RetrievalMetrics } from '@cortex/evals/metrics';
import { embeddingText, lockSource } from '@cortex/indexer/sync';
import type { VoyageModel } from '@cortex/shared/pricing';
import { EMBED_MODEL, PREVIOUS_EMBED_MODEL, RERANK_MODEL } from '@cortex/shared/voyage-models';
import { cachedVoyage, newMeter, type Cache, type Guard } from './cache';
import type { DevelopmentQuestion, IndexedProject } from './questions';

export const MODES = ['bm25', 'vector', 'hybrid', 'full'] satisfies RetrieveMode[];
export type Mode = (typeof MODES)[number];
/** "current" is what the product stores; the others have vectors of their own. */
export const VARIANTS = {
  current: { model: EMBED_MODEL, prefix: true },
  'current-no-prefix': { model: EMBED_MODEL, prefix: false },
  previous: { model: PREVIOUS_EMBED_MODEL, prefix: true },
  'previous-no-prefix': { model: PREVIOUS_EMBED_MODEL, prefix: false },
} as const;
export type Variant = keyof typeof VARIANTS;
export const VARIANT_NAMES = Object.keys(VARIANTS) as Variant[];
export const MODELS = { current: EMBED_MODEL, previous: PREVIOUS_EMBED_MODEL, rerank: RERANK_MODEL } as const;

export type BenchProject = IndexedProject & { embed: boolean };
export type Floor = Strategy['floor'];

/** The modes whose results each floor judges: a rerank score, where there is one, decides alone. */
export const FLOOR_READERS: Record<keyof Floor, Mode[]> = {
  rerank: ['full'], similarity: ['vector', 'hybrid'], terms: ['bm25', 'hybrid'],
};

/**
 * Holds the sync lock of every project, so that no sync changes the chunks a run is scoring.
 * Each lock has a connection of its own, outside the pool that the searches use.
 */
export async function holdProjects(projects: readonly { name: string; sourceId: string }[]) {
  const locks: NonNullable<Awaited<ReturnType<typeof lockSource>>>[] = [];
  const release = async () => { await Promise.all(locks.map((lock) => lock.release())); };
  try {
    for (const { name, sourceId } of projects) {
      const lock = await lockSource(sourceId);
      if (!lock) {
        throw new Error(`"${name}" is held by a sync or another benchmark, so nothing was run. `
          + 'The MCP server starts syncs by itself: try again when it ends');
      }
      locks.push(lock);
    }
  } catch (err) {
    await release();
    throw err;
  }
  return {
    release,
    /** A lock is lost with its connection, and then a sync may have run. */
    async assertHeld() {
      if (!(await Promise.all(locks.map((lock) => lock.isHeld()))).every(Boolean)) {
        throw new Error('A sync lock was lost during the run, so no results were written. Run it again');
      }
    },
  };
}
export type Row = {
  label: string;
  mode: Mode;
  variant: Variant | null;
  sourceIds: string[];
  candidates: number;
  /** A pack is assembled with each from the same search. */
  floors: Floor[];
};

export function planRows(
  projects: readonly BenchProject[],
  { modes, variants, candidates = [REUSE.retrieve.candidates], floors = [REUSE.floor] }:
    { modes: Mode[]; variants: Variant[]; candidates?: number[]; floors?: Floor[] },
): Row[] {
  const all = projects.map((p) => p.sourceId);
  // Every mode but bm25 sends text, so it only reads projects that allow that.
  const sendable = projects.filter((p) => p.embed).map((p) => p.sourceId);
  const sending = sendable.length === 0 ? [] : modes.filter((mode) => mode !== 'bm25');
  const rows: Omit<Row, 'candidates' | 'floors'>[] = [];
  if (modes.includes('bm25')) {
    rows.push({ label: 'bm25', mode: 'bm25', variant: null, sourceIds: all });
    // Over the same projects as the rows it is compared with.
    if (sending.length > 0 && sendable.length < all.length) {
      rows.push({ label: 'bm25, embedded projects only', mode: 'bm25', variant: null, sourceIds: sendable });
    }
  }
  for (const variant of variants) {
    for (const mode of sending) rows.push({ label: `${mode}, ${variant}`, mode, variant, sourceIds: sendable });
  }
  return rows.flatMap((row) => candidates.map((n) => ({ ...row, candidates: n, floors })));
}

/** Which files may be read: retrieve()'s `path`. */
export type PathRule = (file: string, sourceId: string) => boolean;

const sourceArray = (projects: readonly BenchProject[]) => `{${projects.map((p) => p.sourceId).join(',')}}`;

/** The indexed files of the projects that may be read, with what their chunks hold. */
export async function readableFiles(projects: readonly BenchProject[], path: PathRule = () => true) {
  const rows = await db.execute<{ sourceId: string; file: string; chunks: number; current: number }>(sql`
    select repository_id as "sourceId", file_path as file, count(*)::int as chunks,
      (count(*) filter (where embedding is not null and embed_model = ${EMBED_MODEL}))::int as current
    from chunks where repository_id = any(${sourceArray(projects)}::uuid[])
    group by repository_id, file_path`);
  return rows.filter((row) => path(row.file, row.sourceId));
}

/** What each project's index holds of what may be read: recorded with the results. */
export async function indexState(projects: readonly BenchProject[], path: PathRule = () => true) {
  if (projects.length === 0) return [];
  const sources = await db.execute<{ id: string; synced: string | null; failed: boolean }>(sql`
    select id, last_synced_at::text as synced, last_error is not null as failed
    from repositories where id = any(${sourceArray(projects)}::uuid[])`);
  const documents = await db.execute<{ sourceId: string; file: string }>(sql`
    select repository_id as "sourceId", path as file from documents
    where repository_id = any(${sourceArray(projects)}::uuid[])`);
  const files = await readableFiles(projects, path);
  return projects.map(({ name, sourceId, embed }) => {
    const { synced, failed } = sources.find((r) => r.id === sourceId)!;
    const own = files.filter((f) => f.sourceId === sourceId);
    return {
      name,
      embed,
      synced,
      failed,
      files: documents.filter((d) => d.sourceId === sourceId && path(d.file, sourceId)).length,
      chunks: own.reduce((sum, f) => sum + f.chunks, 0),
      current: own.reduce((sum, f) => sum + f.current, 0),
      knowledge: own.some((f) => /(^|\/)evals\/knowledge\//.test(f.file)),
    };
  });
}

const norm = (v: number[]) => Math.sqrt(v.reduce((sum, x) => sum + x * x, 0)) || 1;

/** Exact cosine search over vectors made for one variant, as the database does it for the stored ones. */
export async function variantIndex(
  projects: readonly BenchProject[], sourceIds: string[], variant: Variant, voyage: Voyage, path: PathRule = () => true,
): Promise<VectorSearch> {
  const names = new Map(projects.map((p) => [p.sourceId, p.name]));
  // Left out before anything is embedded: what is excluded is never sent.
  const rows = (await db.select({
    id: chunks.id, sourceId: chunks.repositoryId, filePath: chunks.filePath,
    symbolName: chunks.symbolName, content: chunks.content,
  }).from(chunks).where(inArray(chunks.repositoryId, sourceIds)).orderBy(chunks.filePath, chunks.startLine, chunks.part))
    .filter((c) => path(c.filePath, c.sourceId));
  const texts = rows.map((c) => (VARIANTS[variant].prefix ? embeddingText(c, names.get(c.sourceId)!) : c.content));
  const vectors = await voyage.embed(texts, 'document');
  const held = rows.map((c, i) => ({ id: c.id, sourceId: c.sourceId, vector: vectors[i], norm: norm(vectors[i]) }));
  return (ids, query, limit) => {
    const wanted = new Set(ids);
    const length = norm(query);
    return held
      .filter((c) => wanted.has(c.sourceId))
      .map((c) => ({ id: c.id, score: c.vector.reduce((sum, x, i) => sum + x * query[i], 0) / (c.norm * length) }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
      .slice(0, limit);
  };
}

type PackResult = { floor: Floor; anchorsIn: boolean[]; items: number; tokens: number };
export type QuestionResult = {
  id: string;
  type: DevelopmentQuestion['type'];
  /** Rank of each anchor in the top 10, null for a miss. */
  anchors: { project: string; path: string; rank: number | null }[];
  metrics: RetrievalMetrics;
  latencyMs: number;
  packs: PackResult[];
};
export type RowResult = {
  row: Row;
  /** Questions not run: one of their anchors is in a project this row does not read. */
  leftOut: number;
  usd: number;
  costUnknown: boolean;
  latencyMs: { median: number; p95: number };
  questions: QuestionResult[];
};

/** Nearest rank. */
function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? 0;
}

/** Metrics are over the first 10 results; the pack is made from all the strategy asks for. */
const TOP = 10;

export type RunInput = {
  workspaceId: string;
  projects: readonly BenchProject[];
  questions: readonly DevelopmentQuestion[];
  rows: readonly Row[];
  /** A client per model, or null to plan the cost without sending anything. */
  voyage: ((model: VoyageModel) => Voyage) | null;
  cache: Cache;
  /** Checked before every request to the provider. */
  guard?: Guard;
  /** As in retrieve(): the files the config allows, and the same read again. */
  path?: PathRule;
  current?: CurrentRule;
  /** Throws once the config no longer allows what the run reads. */
  confirm?: () => void;
};

export async function runRows(
  { workspaceId, projects, questions, rows, voyage, cache, guard, path, current, confirm }: RunInput,
): Promise<RowResult[]> {
  // Stored vectors are only a fair variant when all of them are there.
  const stored = rows.find((row) => row.variant === 'current');
  if (stored) {
    for (const project of await indexState(projects.filter((p) => stored.sourceIds.includes(p.sourceId)), path)) {
      const missing = project.chunks - project.current;
      if (missing > 0) {
        throw new Error(
          `${missing} ${missing === 1 ? 'chunk' : 'chunks'} of "${project.name}" without a current vector: run cortex sync`);
      }
    }
  }
  cache.planned.clear();
  const indexes = new Map<Variant, VectorSearch>();
  const results: RowResult[] = [];

  for (const row of rows) {
    const scope = (await resolveScope({ mode: 'local', workspaceId, sourceIds: row.sourceIds }))!;
    const meter = newMeter();
    let client: Voyage | null = null;
    let vectorSearch: VectorSearch | undefined;
    if (row.variant) {
      // Texts are embedded by the variant's model; a rerank has a model of its own.
      const { model } = VARIANTS[row.variant];
      client = cachedVoyage(cache, model, voyage && voyage(model), meter, guard);
      if (row.variant !== 'current') {
        vectorSearch = indexes.get(row.variant) ?? await variantIndex(projects, row.sourceIds, row.variant, client, path);
        indexes.set(row.variant, vectorSearch);
      }
    }
    const asked = questions.filter((q) => q.anchors.every((a) =>
      row.sourceIds.includes(projects.find((p) => p.name === a.project)!.sourceId)));
    // The first search builds the keyword index, which is not part of a query's latency.
    if (row.mode !== 'vector') await retrieve(scope, 'warm up', { mode: 'bm25', voyage: null });

    const answered: QuestionResult[] = [];
    for (const question of asked) {
      const replayed = meter.replayedMs;
      const started = performance.now();
      const { evidence, degraded } = await retrieve(scope, question.question, {
        mode: row.mode, topK: REUSE.retrieve.topK, candidates: row.candidates, voyage: client, patient: true, vectorSearch,
        path, current,
      });
      const latencyMs = Math.round(performance.now() - started + meter.replayedMs - replayed);
      // A search falls back when a request is refused: the refusal says why.
      if (guard?.refused) throw guard.refused;
      // It also drops what has been excluded since, which would be scored as a miss.
      confirm?.();
      // A fallback scored under this configuration would be a wrong number.
      if (voyage && degraded.length > 0) throw new Error(`Search degraded, no results written: ${degraded.join('; ')}`);

      const top = evidence.slice(0, TOP);
      const metrics = computeRetrievalMetrics(top.map((e) => e.chunkId), top.map((e) => e.path), {
        targets: question.targets, unresolved: [], missingChunkIds: [], files: question.anchors.map((a) => a.path),
      });
      const info = await loadPackInfo(scope, evidence);
      const packs = row.floors.map((floor) => {
        const pack = assemble({ task: question.question, evidence, ...info, strategy: { ...REUSE, floor } });
        const inPack = new Set(pack.items.flatMap((item) => item.chunkIds));
        return {
          floor,
          anchorsIn: question.targets.map((ids) => [...ids].some((id) => inPack.has(id))),
          items: pack.items.length,
          tokens: pack.tokens,
        };
      });
      answered.push({
        id: question.id,
        type: question.type,
        anchors: question.anchors.map(({ project, path }, i) => {
          const at = top.findIndex((e) => question.targets[i].has(e.chunkId));
          return { project, path, rank: at === -1 ? null : at + 1 };
        }),
        metrics,
        latencyMs,
        packs,
      });
    }
    const latencies = answered.map((q) => q.latencyMs);
    results.push({
      row,
      leftOut: questions.length - asked.length,
      usd: meter.usd,
      costUnknown: meter.unknown,
      latencyMs: { median: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
      questions: answered,
    });
  }
  return results;
}

/** Counts, so that a percentage is never shown without what it is out of. */
export function summarize({ row, leftOut, questions }: RowResult) {
  const scored = questions.filter((q) => q.anchors.length > 0);
  const noAnswer = questions.filter((q) => q.anchors.length === 0);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const at = (k: 5 | 10) => ({
    found: sum(scored.map((q) => q.metrics.hit_rate_at_k![k]!)),
    anchors: Math.round(sum(scored.map((q) => q.metrics.recall_at_k![k]! * q.anchors.length))),
  });
  const [five, ten] = [at(5), at(10)];
  return {
    questions: questions.length,
    leftOut,
    scored: scored.length,
    anchorCount: sum(scored.map((q) => q.anchors.length)),
    noAnswer: noAnswer.length,
    found: { 5: five.found, 10: ten.found },
    anchors: { 5: five.anchors, 10: ten.anchors },
    metrics: aggregateRetrievalMetrics(scored.map((q) => q.metrics)),
    packs: row.floors.map((floor, i) => ({
      floor,
      anchorsIn: sum(scored.map((q) => q.packs[i].anchorsIn.filter(Boolean).length)),
      withAnchor: scored.filter((q) => q.packs[i].anchorsIn.some(Boolean)).length,
      noAnswerEmpty: noAnswer.filter((q) => q.packs[i].items === 0).length,
      medianItems: percentile(questions.map((q) => q.packs[i].items), 0.5),
      medianTokens: percentile(questions.map((q) => q.packs[i].tokens), 0.5),
    })),
  };
}
