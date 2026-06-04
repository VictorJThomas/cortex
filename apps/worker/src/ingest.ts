import { simpleGit } from 'simple-git';
import * as tmp from 'tmp';
import { db, repositories, chunks, ingestionJobs, eq, sql } from '@cortex/db';
import type { IngestionJobData } from '@cortex/queue';
import type { Logger } from '@cortex/shared/logger';
import { walkFiles } from './walker';
import { chunkFile } from './chunker';
import { embedRepository } from './embedding';

type StatusUpdater = (status: string, message?: string) => void | Promise<void>;

// No-op logger so callers without observability still work.
const noopLog = { info() {}, warn() {}, error() {}, child() { return noopLog; } } as unknown as Logger;

export async function ingestRepository(data: IngestionJobData, onStatus: StatusUpdater, log: Logger = noopLog) {
  const { repositoryId, githubUrl, accessToken } = data;
  const tmpDir = tmp.dirSync({ unsafeCleanup: true });

  try {
    await db.update(repositories)
      .set({ status: 'cloning', statusMessage: 'Cloning repository...' })
      .where(eq(repositories.id, repositoryId));
    await onStatus('cloning');

    // Never log cloneUrl — it may contain an access token
    const cloneUrl = accessToken
      ? githubUrl.replace('https://', `https://x-access-token:${accessToken}@`)
      : githubUrl;

    const cloneStart = Date.now();
    const git = simpleGit();
    await git.clone(cloneUrl, tmpDir.name, ['--depth', '1', '--single-branch']);

    const repoGit = simpleGit(tmpDir.name);
    const sha = (await repoGit.revparse(['HEAD'])).trim();
    const branch = (await repoGit.revparse(['--abbrev-ref', 'HEAD'])).trim();
    log.info({ stage: 'clone', durationMs: Date.now() - cloneStart, sha, branch }, 'clone complete');

    await db.update(repositories)
      .set({ status: 'chunking', statusMessage: 'Walking file tree...' })
      .where(eq(repositories.id, repositoryId));
    await onStatus('chunking');

    const chunkStart = Date.now();
    const files = await walkFiles(tmpDir.name);
    log.info({ stage: 'chunk', fileCount: files.length }, 'file tree walked');

    if (files.length > 20_000) {
      throw new Error(`Repository has too many files (${files.length}). Max 20,000.`);
    }

    let chunkCount = 0;
    const BATCH = 100;
    let buffer: Parameters<typeof db.insert>[0] extends infer T ? any[] : any[] = [];

    for (const file of files) {
      try {
        const fileChunks = await chunkFile(file, tmpDir.name);
        for (const chunk of fileChunks) {
          buffer.push({ ...chunk, repositoryId });
          if (buffer.length >= BATCH) {
            await db.insert(chunks).values(buffer).onConflictDoNothing();
            chunkCount += buffer.length;
            buffer = [];
            await db.update(repositories)
              .set({ statusMessage: `Chunked ${chunkCount} chunks...` })
              .where(eq(repositories.id, repositoryId));
          }
        }
      } catch (err) {
        // Log path + error TYPE only — never the err (may carry user-repo content).
        log.warn({ filePath: file.relativePath, errType: err instanceof Error ? err.name : typeof err }, 'chunk skipped');
      }
    }

    if (buffer.length > 0) {
      await db.insert(chunks).values(buffer).onConflictDoNothing();
      chunkCount += buffer.length;
    }
    log.info({ stage: 'chunk', durationMs: Date.now() - chunkStart, chunkCount }, 'chunking complete');

    await db.update(repositories)
      .set({ status: 'embedding', statusMessage: 'Generating embeddings...' })
      .where(eq(repositories.id, repositoryId));
    await onStatus('embedding', 'Generating embeddings...');

    const embedStart = Date.now();
    await embedRepository(repositoryId, async (progress) => {
      await db.update(repositories)
        .set({ statusMessage: `Embedding chunks: ${progress.done}/${progress.total}` })
        .where(eq(repositories.id, repositoryId));
    });
    log.info({ stage: 'embed', durationMs: Date.now() - embedStart }, 'embedding complete');

    await db.update(repositories)
      .set({
        status: 'ready',
        statusMessage: null,
        lastSyncedCommitSha: sha,
        defaultBranch: branch,
        fileCount: files.length,
        chunkCount,
        indexedAt: new Date(),
      })
      .where(eq(repositories.id, repositoryId));
    await onStatus('ready');

  } catch (err) {
    log.error({ errType: err instanceof Error ? err.name : typeof err, message: err instanceof Error ? err.message : String(err) }, 'ingestion failed');
    await db.update(repositories)
      .set({
        status: 'failed',
        statusMessage: err instanceof Error ? err.message : String(err),
      })
      .where(eq(repositories.id, repositoryId));
    throw err;
  } finally {
    tmpDir.removeCallback();
  }
}

export async function retryEmbedding(repositoryId: string, log: Logger = noopLog): Promise<void> {
  try {
    await embedRepository(repositoryId, async (progress) => {
      await db.update(repositories)
        .set({ statusMessage: `Embedding chunks: ${progress.done}/${progress.total}` })
        .where(eq(repositories.id, repositoryId));
    });

    const [{ count }] = await db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(chunks)
      .where(eq(chunks.repositoryId, repositoryId));

    await db.update(repositories)
      .set({ status: 'ready', statusMessage: null, indexedAt: new Date(), chunkCount: count })
      .where(eq(repositories.id, repositoryId));
  } catch (err) {
    log.error({ errType: err instanceof Error ? err.name : typeof err, message: err instanceof Error ? err.message : String(err) }, 'retry embedding failed');
    await db.update(repositories)
      .set({ status: 'failed', statusMessage: err instanceof Error ? err.message : String(err) })
      .where(eq(repositories.id, repositoryId));
    throw err;
  }
}
