import { simpleGit } from 'simple-git';
import * as tmp from 'tmp';
import { db, repositories, chunks, ingestionJobs, eq, sql } from '@cortex/db';
import type { IngestionJobData } from '@cortex/queue';
import { walkFiles } from './walker';
import { chunkFile } from './chunker';
import { embedRepository } from './embedding';

type StatusUpdater = (status: string, message?: string) => void | Promise<void>;

export async function ingestRepository(data: IngestionJobData, onStatus: StatusUpdater) {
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

    const git = simpleGit();
    await git.clone(cloneUrl, tmpDir.name, ['--depth', '1', '--single-branch']);

    const repoGit = simpleGit(tmpDir.name);
    const sha = (await repoGit.revparse(['HEAD'])).trim();
    const branch = (await repoGit.revparse(['--abbrev-ref', 'HEAD'])).trim();

    await db.update(repositories)
      .set({ status: 'chunking', statusMessage: 'Walking file tree...' })
      .where(eq(repositories.id, repositoryId));
    await onStatus('chunking');

    const files = await walkFiles(tmpDir.name);
    console.log(`[ingest] found ${files.length} files`);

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
        console.warn(`[ingest] skipped ${file.relativePath}:`, err);
      }
    }

    if (buffer.length > 0) {
      await db.insert(chunks).values(buffer).onConflictDoNothing();
      chunkCount += buffer.length;
    }

    await db.update(repositories)
      .set({ status: 'embedding', statusMessage: 'Generating embeddings...' })
      .where(eq(repositories.id, repositoryId));
    await onStatus('embedding', 'Generating embeddings...');

    await embedRepository(repositoryId, async (progress) => {
      await db.update(repositories)
        .set({ statusMessage: `Embedding chunks: ${progress.done}/${progress.total}` })
        .where(eq(repositories.id, repositoryId));
    });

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
    console.error('[ingest] failed:', err);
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

export async function retryEmbedding(repositoryId: string): Promise<void> {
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
    console.error('[retry-embed] failed:', err);
    await db.update(repositories)
      .set({ status: 'failed', statusMessage: err instanceof Error ? err.message : String(err) })
      .where(eq(repositories.id, repositoryId));
    throw err;
  }
}
