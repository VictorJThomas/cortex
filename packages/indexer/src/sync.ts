// Brings one source's rows up to date with a folder. Imported as '@cortex/indexer/sync':
// it opens the database, which the rest of this package must not do.
import { createHash } from 'node:crypto';
import {
  db, chunks, documents, repositories, tryAdvisoryLock, eq, and, gt, sql, isNull, inArray, type AdvisoryLock,
} from '@cortex/db';
import { packBatches } from '@cortex/shared/voyage-batches';
import { listPaths, readSource, type ListOptions, type SkippedFile } from './files';
import { chunkSource, type ChunkRecord } from './chunker';
import type { WalkedFile } from './walker';

export type Embedder = {
  model: string;
  /**
   * One vector per text, in order. The texts fit in one request. `confirm` throws once nothing
   * more may be sent: ask it before any further request for them (a retry, a split).
   */
  embed(texts: string[], confirm?: () => Promise<void>): Promise<number[][]>;
};

export type SyncSource = { id: string; root: string };

export type SyncProgress = { stage: 'files' | 'embed'; done: number; total: number };

export type SyncOptions = {
  files?: ListOptions;
  embedder: Embedder;
  /** The commit of a fresh clone. Omit for a working copy. */
  sourceRef?: string;
  /** Fail before writing anything when more files than this are listed. */
  maxFiles?: number;
  onProgress?: (progress: SyncProgress) => unknown;
  /**
   * Read and chunk every file again, and compare every vector with the text it should have come
   * from: new secret patterns, chunker, header and project name changes never reach unchanged files.
   */
  reread?: boolean;
  /**
   * What the config was that the sync runs for. Stored with its success, for a local source.
   * When that is not what was last synced, only content says that a file did not change.
   */
  syncedAs?: string;
  /** Which files may be sent to the model now. Asked again before every request. */
  allowed?: () => (file: string) => boolean;
  /**
   * Embed only chunks that have no vector at all, so that a new model or header is not paid
   * for without anybody asking.
   */
  onlyUnembedded?: boolean;
};

export type SyncResult =
  | { status: 'busy' }
  | {
      status: 'synced';
      added: number;
      updated: number;
      removed: number;
      unchanged: number;
      fileCount: number;
      chunkCount: number;
      embedded: number;
      /** Set when the text is indexed but some chunks still have no vector. */
      embedError: string | null;
      skipped: SkippedFile[];
    };

const EMBED_CONCURRENCY = 3;
const INSERT_BATCH = 500;
const STALE_PAGE = 1000;

type EmbeddedChunk = { content: string; filePath: string; symbolName?: string | null };

/** The text sent to the model for a chunk. embed_hash and the embedding both come from here. */
export function embeddingText(chunk: EmbeddedChunk, project: string): string {
  // Rows from before documents existed may hold backslashes.
  const header = [project, chunk.filePath.replaceAll('\\', '/'), chunk.symbolName].filter(Boolean).join(' > ');
  return `${header}\n\n${chunk.content}`;
}

export function embedHash(model: string, text: string): string {
  return createHash('sha256').update(`${model}\n${text}`).digest('hex');
}

/** An error message that is safe to store and log. */
export function safeErrorMessage(err: unknown): string {
  // A failed query's message repeats its parameters, which hold file content.
  const source = err instanceof Error && err.message.startsWith('Failed query')
    ? err.cause ?? 'Database query failed'
    : err;
  const message = source instanceof Error ? source.message : String(source);
  return message.replace(/\/\/[^/\s'"]*@/g, '//***@').slice(0, 500);
}

const lockKey = (sourceId: string) => `cortex:sync:${sourceId}`;

// Called before writing. Without the lock another sync may be running, and what this
// one read earlier may no longer be true.
type AssertLock = () => Promise<void>;
const lockCheck = (lock: AdvisoryLock): AssertLock => async () => {
  if (!(await lock.isHeld())) throw new Error('The sync lock was lost, so the sync stopped before writing more');
};

/** The lock a sync or embed of a source holds: null while one runs. */
export const lockSource = (sourceId: string) => tryAdvisoryLock(lockKey(sourceId));

/** Whether a sync or embed of this source is running now. */
export async function isSyncRunning(sourceId: string): Promise<boolean> {
  const lock = await tryAdvisoryLock(lockKey(sourceId));
  await lock?.release();
  return !lock;
}

const setLastError = (sourceId: string, lastError: string) =>
  db.update(repositories).set({ lastError }).where(eq(repositories.id, sourceId));

async function findSource(sourceId: string) {
  const [row] = await db
    .select({
      embedEnabled: repositories.embedEnabled, name: repositories.name, githubFullName: repositories.githubFullName,
      syncedConfig: repositories.syncedConfig,
    })
    .from(repositories)
    .where(eq(repositories.id, sourceId));
  if (!row) throw new Error('Source not found');
  // Rows older than the name column have only the GitHub name.
  return { embedEnabled: row.embedEnabled, project: row.name ?? row.githubFullName ?? '', syncedConfig: row.syncedConfig };
}

export async function syncSource(source: SyncSource, options: SyncOptions): Promise<SyncResult> {
  const lock = await tryAdvisoryLock(lockKey(source.id));
  if (!lock) return { status: 'busy' };
  const assertLock = lockCheck(lock);
  try {
    const { embedEnabled, project, syncedConfig } = await findSource(source.id);
    const { syncedAs } = options;
    const otherConfig = syncedAs !== undefined && syncedConfig !== syncedAs;
    // Rows of this run are about to be written: an earlier config must not pass for synced.
    // Null stays null, which no config equals either.
    if (otherConfig) {
      await db.update(repositories).set({ syncedConfig: '' }).where(and(
        eq(repositories.id, source.id), sql`${repositories.syncedConfig} is not null`));
    }
    const counts = await indexFiles(source, project, options, assertLock, otherConfig);
    // The keyword index is current from here on, whatever happens to the embeddings.
    await db.update(repositories)
      .set({ lastSyncedAt: new Date(), lastError: null, ...(syncedAs !== undefined && { syncedConfig: syncedAs }) })
      .where(eq(repositories.id, source.id));

    let embedded = 0;
    let embedError: string | null = null;
    if (embedEnabled) {
      try {
        embedded = await embedMissing(source.id, project, options.embedder, assertLock, {
          compareAll: options.reread, onlyUnembedded: options.onlyUnembedded, allowed: options.allowed,
        }, options.onProgress);
      } catch (err) {
        embedError = safeErrorMessage(err);
        await setLastError(source.id, embedError);
      }
    }

    const [totals] = await db.execute<{ files: number; chunks: number }>(sql`
      select
        (select count(*) from ${documents} where ${eq(documents.repositoryId, source.id)})::int as files,
        (select count(*) from ${chunks} where ${eq(chunks.repositoryId, source.id)})::int as chunks
    `);
    return { status: 'synced', ...counts, fileCount: totals.files, chunkCount: totals.chunks, embedded, embedError };
  } catch (err) {
    const message = safeErrorMessage(err);
    await setLastError(source.id, message);
    throw new Error(message);
  } finally {
    await lock.release();
  }
}

/** Embeds the chunks that have no current vector, without looking at any file. */
export async function embedSource(
  sourceId: string,
  embedder: Embedder,
  onProgress?: SyncOptions['onProgress'],
): Promise<{ status: 'busy' } | { status: 'embedded'; embedded: number }> {
  const lock = await tryAdvisoryLock(lockKey(sourceId));
  if (!lock) return { status: 'busy' };
  try {
    const { embedEnabled, project } = await findSource(sourceId);
    const embedded = embedEnabled
      ? await embedMissing(sourceId, project, embedder, lockCheck(lock), { compareAll: true }, onProgress)
      : 0;
    await db.update(repositories).set({ lastError: null }).where(eq(repositories.id, sourceId));
    return { status: 'embedded', embedded };
  } catch (err) {
    const message = safeErrorMessage(err);
    await setLastError(sourceId, message);
    throw new Error(message);
  } finally {
    await lock.release();
  }
}

async function indexFiles(
  source: SyncSource,
  project: string,
  { files: listOptions, embedder, sourceRef, maxFiles, onProgress, reread }: SyncOptions,
  assertLock: AssertLock,
  // The index may hold another folder's files under the same paths.
  otherConfig: boolean,
) {
  // Throws for a missing or unreadable root, before anything changes.
  const { files, skipped } = await listPaths(source.root, listOptions);
  if (maxFiles !== undefined && files.length > maxFiles) {
    throw new Error(`Source has too many files (${files.length}). Max ${maxFiles}.`);
  }
  await hashLegacyVectors(source.id);

  const known = new Map((await db
    .select({
      id: documents.id, path: documents.path, contentHash: documents.contentHash,
      size: documents.size, mtimeMs: documents.mtimeMs,
    })
    .from(documents)
    .where(eq(documents.repositoryId, source.id)))
    .map((d) => [d.path, d]));
  // What stays indexed. A file that cannot be read right now keeps its last good version,
  // unless that may be of another config's file.
  const unreadable = otherConfig ? [] : skipped.filter((s) => s.reason === 'unreadable').map((s) => s.path);
  const keep = new Set(unreadable);
  let added = 0;
  let updated = 0;
  let unchanged = 0;

  for (const [index, file] of files.entries()) {
    const path = file.relativePath;
    const document = known.get(path);
    // The mtimes of a clone say when it was cloned, so only the hash can tell.
    const mtimeMs = sourceRef ? null : file.mtimeMs;

    if (!reread && !otherConfig && document && mtimeMs !== null && document.mtimeMs === mtimeMs && document.size === file.size) {
      keep.add(path);
      unchanged++;
    } else {
      const read = await readSource(file);
      if ('reason' in read) {
        skipped.push({ path, reason: read.reason });
        if (read.reason === 'unreadable' && !otherConfig) {
          keep.add(path);
          unreadable.push(path);
        }
      } else {
        keep.add(path);
        const contentHash = createHash('sha256').update(read.bytes).digest('hex');
        if (!reread && document?.contentHash === contentHash) {
          if (document.mtimeMs !== mtimeMs) {
            await assertLock();
            await db.update(documents).set({ mtimeMs }).where(eq(documents.id, document.id));
          }
          unchanged++;
        } else {
          await assertLock();
          await writeDocument(source.id, project, file, embedder.model, {
            content: read.text, contentHash, size: read.bytes.length, mtimeMs, sourceRef: sourceRef ?? null,
          });
          if (document) updated++;
          else added++;
        }
      }
    }
    if ((index + 1) % 25 === 0 || index + 1 === files.length) {
      await onProgress?.({ stage: 'files', done: index + 1, total: files.length });
    }
  }

  const gone = [...known.values()].filter((d) => !keep.has(d.path)).map((d) => d.id);
  await assertLock();
  if (gone.length > 0) await db.delete(documents).where(inArray(documents.id, gone));
  // Rows from before documents existed: everything listed has been rewritten by now.
  await db.delete(chunks).where(and(
    eq(chunks.repositoryId, source.id),
    isNull(chunks.documentId),
    unreadable.length > 0 ? sql`replace(${chunks.filePath}, chr(92), '/') not in ${unreadable}` : undefined,
  ));

  return { added, updated, removed: gone.length, unchanged, skipped };
}

// Vectors stored before embed_hash existed were made from the chunk content alone, by
// voyage-code-3, and are labelled as that. The embedded text has a header since, so they are
// replaced rather than reused.
async function hashLegacyVectors(sourceId: string) {
  await db.execute(sql`
    update ${chunks} set
      embed_model = coalesce(embed_model, 'voyage-code-3'),
      embed_hash = encode(sha256(convert_to(coalesce(embed_model, 'voyage-code-3') || chr(10) || content, 'UTF8')), 'hex')
    where ${eq(chunks.repositoryId, sourceId)}
      and document_id is null and embed_hash is null and embedding is not null
  `);
}

// The document and its chunks change in one transaction: a reader, or a crash, sees the
// old file or the new one.
async function writeDocument(
  repositoryId: string,
  project: string,
  file: WalkedFile,
  model: string,
  values: { content: string; contentHash: string; size: number; mtimeMs: number | null; sourceRef: string | null },
) {
  const path = file.relativePath;
  const records = (await chunkSource(file, values.content))
    .map((record) => ({ record, hash: embedHash(model, embeddingText(record, project)) }));

  await db.transaction(async (tx) => {
    const row = { ...values, fileType: file.fileType, language: records[0]?.record.language ?? null, indexedAt: new Date() };
    const [{ id }] = await tx.insert(documents)
      .values({ repositoryId, path, ...row })
      .onConflictDoUpdate({ target: [documents.repositoryId, documents.path], set: row })
      .returning({ id: documents.id });

    // Looked up before the old chunks go: most of them come back unchanged.
    const stored = records.length === 0 ? [] : await tx
      .select({ hash: chunks.embedHash, embedding: chunks.embedding, embeddedAt: chunks.embeddedAt })
      .from(chunks)
      .where(and(
        eq(chunks.repositoryId, repositoryId),
        inArray(chunks.embedHash, records.map((r) => r.hash)),
        sql`${chunks.embedding} is not null`,
      ));
    const vectors = new Map(stored.map((s) => [s.hash, s]));

    await tx.delete(chunks).where(and(
      eq(chunks.repositoryId, repositoryId),
      // Older rows have no document, and may be stored with backslashes.
      sql`(${chunks.documentId} = ${id} or (${chunks.documentId} is null and replace(${chunks.filePath}, chr(92), '/') = ${path}))`,
    ));

    for (let i = 0; i < records.length; i += INSERT_BATCH) {
      await tx.insert(chunks).values(records.slice(i, i + INSERT_BATCH).map(({ record, hash }) => {
        const vector = vectors.get(hash);
        return {
          ...record,
          repositoryId,
          documentId: id,
          ...(vector && { embedding: vector.embedding, embeddedAt: vector.embeddedAt, embedModel: model, embedHash: hash }),
        };
      }));
    }
  });
}

// A normal sync runs often, so it only reads the chunks that have no vector of the current model.
// A new header or project name leaves the model alone: finding that means hashing the text of every
// chunk, which only the embed job and a full re-read (compareAll) do.
type StaleOptions = Pick<SyncOptions, 'onlyUnembedded' | 'allowed'> & { compareAll?: boolean };

async function staleChunks(sourceId: string, project: string, model: string, { compareAll, onlyUnembedded }: StaleOptions) {
  const stale: { id: string; path: string; text: string }[] = [];
  let after: string | undefined;
  for (;;) {
    // In pages: only the stale ones are kept in memory.
    const page = await db
      .select({
        id: chunks.id, content: chunks.content, filePath: chunks.filePath, symbolName: chunks.symbolName,
        embedded: sql<boolean>`${chunks.embedding} is not null`,
        embedModel: chunks.embedModel, embedHash: chunks.embedHash,
      })
      .from(chunks)
      .where(and(
        eq(chunks.repositoryId, sourceId),
        onlyUnembedded ? isNull(chunks.embedding)
          : compareAll ? undefined : sql`(${chunks.embedding} is null or ${chunks.embedModel} is distinct from ${model})`,
        after ? gt(chunks.id, after) : undefined,
      ))
      .orderBy(chunks.id)
      .limit(STALE_PAGE);
    for (const chunk of page) {
      const text = embeddingText(chunk, project);
      if (!chunk.embedded || chunk.embedModel !== model || chunk.embedHash !== embedHash(model, text)) {
        stale.push({ id: chunk.id, path: chunk.filePath.replaceAll('\\', '/'), text });
      }
    }
    if (page.length < STALE_PAGE) return stale;
    after = page[page.length - 1].id;
  }
}

/** Embeddings were switched off for the source while a run was under way. */
class SwitchedOff extends Error {}

async function confirmEnabled(sourceId: string) {
  const [row] = await db
    .select({ embedEnabled: repositories.embedEnabled })
    .from(repositories)
    .where(eq(repositories.id, sourceId));
  if (!row?.embedEnabled) throw new SwitchedOff('Embeddings were turned off for this source');
}

// Each batch is one request, stored as it arrives: a failure discards no vector that was paid for,
// except within a split batch (see VoyageClient). An old vector stays until its replacement is stored.
async function embedMissing(
  sourceId: string,
  project: string,
  embedder: Embedder,
  assertLock: AssertLock,
  options: StaleOptions,
  onProgress?: SyncOptions['onProgress'],
): Promise<number> {
  const missing = await staleChunks(sourceId, project, embedder.model, options);
  if (missing.length === 0) return 0;

  // The same cut the client makes, so that it sends each batch as it is.
  let start = 0;
  const batches = packBatches(missing.map((chunk) => chunk.text))
    .map(({ length }) => missing.slice(start, start += length));

  let next = 0;
  let done = 0;
  let stopped = false;
  await onProgress?.({ stage: 'embed', done, total: missing.length });

  const worker = async () => {
    while (!stopped && next < batches.length) {
      const may = options.allowed?.();
      const all = batches[next++];
      const batch = may ? all.filter((chunk) => may(chunk.path)) : all;
      if (batch.length === 0) continue;
      const confirm = async () => {
        await confirmEnabled(sourceId);
        const now = options.allowed?.();
        if (now && !batch.every((chunk) => now(chunk.path))) throw new SwitchedOff('Files of the request are excluded now');
      };
      try {
        // Read again for every batch: switching off stops what has not been sent.
        await confirm();
        const texts = batch.map((chunk) => chunk.text);
        const vectors = await embedder.embed(texts, confirm);
        if (vectors.length !== batch.length) {
          throw new Error(`The embedder returned ${vectors.length} vectors for ${batch.length} texts`);
        }
        const rows = sql.join(batch.map((chunk, i) =>
          sql`(${chunk.id}::uuid, ${`[${vectors[i].join(',')}]`}::vector, ${embedHash(embedder.model, texts[i])})`), sql`, `);
        await assertLock();
        await db.execute(sql`
          update ${chunks} set embedding = v.embedding, embedded_at = now(), embed_model = ${embedder.model}, embed_hash = v.hash
          from (values ${rows}) as v(id, embedding, hash)
          where chunks.id = v.id
        `);
        done += batch.length;
        await onProgress?.({ stage: 'embed', done, total: missing.length });
      } catch (err) {
        stopped = true;
        // Not a failure: the source is now as one whose embeddings were off from the start.
        if (err instanceof SwitchedOff) return;
        throw err;
      }
    }
  };

  // All workers finish before the caller releases the lock.
  const results = await Promise.allSettled(Array.from({ length: EMBED_CONCURRENCY }, worker));
  const rejected = results.find((r) => r.status === 'rejected');
  if (rejected) throw rejected.reason;
  return done;
}
