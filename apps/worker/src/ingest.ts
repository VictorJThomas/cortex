import { DelayedError, UnrecoverableError, type Job, type Worker } from 'bullmq';
import { simpleGit } from 'simple-git';
import * as tmp from 'tmp';
import { db, repositories, chunks, accounts, workspaceMembers, ingestionJobs, eq, and, gt, inArray, sql } from '@cortex/db';
import type { IngestionJobData, EmbedJobData } from '@cortex/queue';
import type { Logger } from '@cortex/shared/logger';
import {
  syncSource, embedSource, isSyncRunning, safeErrorMessage, type Embedder, type SyncProgress,
} from '@cortex/indexer/sync';
import { voyageEmbedder } from './embedding';

type StatusUpdater = (status: string, message?: string) => void | Promise<void>;

// No-op logger so callers without observability still work.
const noopLog = { info() {}, warn() {}, error() {}, child() { return noopLog; } } as unknown as Logger;

const MAX_FILES = 20_000;
const BUSY_DELAY_MS = 60_000;

export const REPOSITORY_UNAVAILABLE = "This repository is private or doesn't exist. "
  + 'The hosted site reads public repositories only; use the Cortex CLI for private code.';
// What git says when the answer will be the same next time. A 403 counts only with the access
// wording: without it, it may be a rate limit. "Authentication failed" is not here: it means the
// stored token was refused, which says nothing about the repository.
const REFUSED = /remote: Write access to repository not granted|remote: Repository not found|fatal: repository '[^']*' not found|fatal: could not read Username/;

// Without a terminal git fails when it wants credentials. With one, as in local development, it
// would wait for an answer. Set here because simple-git's env() replaces the whole environment,
// and named in GIT_ENV because simple-git keeps GIT_* variables from git unless they are.
process.env.GIT_TERMINAL_PROMPT = '0';
const GIT_ENV = { allowEnvironment: ['GIT_TERMINAL_PROMPT'] };

/** Another sync holds the repository's lock, so this job has nothing to say about it yet. */
export class SyncBusyError extends Error {
  constructor() {
    super('A sync of this repository is already running');
    this.name = 'SyncBusyError';
  }
}

// A busy job waits and runs again without using up an attempt. Failing it instead would
// strand the repository when the lock outlives its worker, and writing a status would
// overwrite that of a sync that really is running.
export async function postponeWhenBusy(
  job: Pick<Job, 'moveToDelayed'>,
  token: string | undefined,
  run: () => Promise<void>,
  delayMs = BUSY_DELAY_MS,
) {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof SyncBusyError)) throw err;
    await job.moveToDelayed(Date.now() + delayMs, token);
    throw new DelayedError();
  }
}

export const STOPPED = 'Indexing stopped before it finished. Try again.';
export const IN_PROGRESS = ['pending', 'cloning', 'chunking', 'embedding'];
export const OPEN_JOB = ['queued', 'running'];

/**
 * Calls `settle` for a job that will not run again. Also for one BullMQ failed by itself, as a
 * job that stalled too often: its handler never sees it, so nothing else would.
 */
export function onFinalFailure<T>(worker: Worker<T>, settle: (job: Job<T>, err: Error) => Promise<void>, log: Logger = noopLog) {
  worker.on('failed', (job, err) => {
    // Only a job with no attempt left has finished.
    if (!job?.finishedOn) return;
    settle(job, err).catch((failure) => {
      log.error({ jobId: job.id, message: safeErrorMessage(failure) }, 'failed job not settled');
    });
  });
}

/** Leaves nothing in progress behind a failed ingestion job, so that "Try again" works. */
export async function settleIngestion({ repositoryId }: IngestionJobData, jobId: string): Promise<void> {
  // One update, so that a handler finishing right now is not overwritten.
  const closed = await setOpenJob(db, repositoryId, jobId, { status: 'failed', completedAt: new Date(), error: STOPPED });
  if (!closed) {
    const [own] = await db.select({ id: ingestionJobs.id }).from(ingestionJobs)
      .where(and(eq(ingestionJobs.repositoryId, repositoryId), eq(ingestionJobs.bullJobId, jobId)));
    // The handler got to the end of it.
    if (own) return;
  }
  // Compared inside Postgres: the column has no time zone.
  // The newest: the previous version numbered its ids by the queue, so one can turn up again.
  const ownCreatedAt = sql`(select max(created_at) from ingestion_jobs
    where repository_id = ${repositoryId} and bull_job_id = ${jobId})`;
  const [newer] = await db.select({ id: ingestionJobs.id }).from(ingestionJobs)
    .where(and(
      eq(ingestionJobs.repositoryId, repositoryId),
      inArray(ingestionJobs.status, OPEN_JOB),
      closed ? gt(ingestionJobs.createdAt, ownCreatedAt) : undefined,
    ))
    .limit(1);
  if (newer) return;
  await db.update(repositories).set({ status: 'failed', statusMessage: STOPPED, lastError: STOPPED })
    .where(and(eq(repositories.id, repositoryId), inArray(repositories.status, IN_PROGRESS)));
  // A repository in use stays as it is, without the progress of a run that is over.
  await db.update(repositories).set({ statusMessage: null })
    .where(and(eq(repositories.id, repositoryId), eq(repositories.status, 'ready')));
}

/** The same for an embed job, which has no job row. A repository in use stays ready. */
export async function settleEmbed({ repositoryId }: EmbedJobData, err: Error): Promise<void> {
  const [ingesting] = await db.select({ id: ingestionJobs.id }).from(ingestionJobs)
    .where(and(eq(ingestionJobs.repositoryId, repositoryId), inArray(ingestionJobs.status, OPEN_JOB)))
    .limit(1);
  if (ingesting) return;
  await db.update(repositories).set({ status: 'failed', statusMessage: STOPPED, lastError: STOPPED })
    .where(and(eq(repositories.id, repositoryId), inArray(repositories.status, IN_PROGRESS)));
  // A handler that ran to its end has stored this very message, which says more.
  await db.update(repositories)
    .set({
      statusMessage: null,
      lastError: sql`case when ${repositories.lastError} = ${err.message} then ${repositories.lastError} else ${STOPPED} end`,
    })
    .where(and(eq(repositories.id, repositoryId), eq(repositories.status, 'ready')));
}

const setRepo = (id: string, values: Partial<typeof repositories.$inferInsert>) =>
  db.update(repositories).set(values).where(eq(repositories.id, id));

const setJob = (repositoryId: string, jobId: string, values: Partial<typeof ingestionJobs.$inferInsert>) =>
  db.update(ingestionJobs).set(values)
    .where(and(eq(ingestionJobs.repositoryId, repositoryId), eq(ingestionJobs.bullJobId, jobId)));

// Only while the job's row is open: a settled job is over, whatever its handler still does.
async function setOpenJob(
  database: Pick<typeof db, 'update'>,
  repositoryId: string,
  jobId: string,
  values: Partial<typeof ingestionJobs.$inferInsert>,
): Promise<boolean> {
  const rows = await database.update(ingestionJobs).set(values)
    .where(and(
      eq(ingestionJobs.repositoryId, repositoryId),
      eq(ingestionJobs.bullJobId, jobId),
      inArray(ingestionJobs.status, OPEN_JOB),
    ))
    .returning({ id: ingestionJobs.id });
  return rows.length > 0;
}

const progressMessage = ({ stage, done, total }: SyncProgress) =>
  stage === 'files' ? `Indexed ${done}/${total} files` : `Embedding chunks: ${done}/${total}`;

// Job data carries ids only, so the token is read here, and only for a user who is still
// a member of the workspace.
async function githubToken(userId: string | undefined, workspaceId: string): Promise<string | null> {
  if (!userId) return null;
  const [account] = await db
    .select({ token: accounts.access_token })
    .from(accounts)
    .innerJoin(workspaceMembers, eq(workspaceMembers.userId, accounts.userId))
    .where(and(eq(accounts.userId, userId), eq(accounts.provider, 'github'), eq(workspaceMembers.workspaceId, workspaceId)))
    .limit(1);
  return account?.token ?? null;
}

export async function ingestRepository(
  data: IngestionJobData,
  job: { id: string; finalAttempt: boolean },
  onStatus: StatusUpdater,
  log: Logger = noopLog,
  embedder: Embedder = voyageEmbedder(),
) {
  const { repositoryId } = data;
  const [repo] = await db
    .select({ workspaceId: repositories.workspaceId, githubUrl: repositories.githubUrl, status: repositories.status })
    .from(repositories)
    .where(eq(repositories.id, repositoryId));
  if (!repo) return;
  // A repository in use is brought up to date where it stands: it stays 'ready' and searchable.
  const inUse = repo.status === 'ready';
  // BullMQ can fail a job as stalled while its handler still runs. Once that is settled,
  // nothing of the run may look under way again.
  const notSettled = sql`not exists (select 1 from ingestion_jobs j where j.repository_id = ${repositoryId}
    and j.bull_job_id = ${job.id} and j.status in ('completed', 'failed'))`;
  const setProgress = (status: string | undefined, statusMessage: string) =>
    db.update(repositories).set({ ...(!inUse && status && { status }), statusMessage })
      .where(and(eq(repositories.id, repositoryId), notSettled));

  // The row for the job stays queued while it waits.
  const waiting = () => setOpenJob(db, repositoryId, job.id, { status: 'queued', completedAt: null });
  // Asked before any status is written: a running sync owns them. syncSource checks again.
  if (await isSyncRunning(repositoryId)) {
    await waiting();
    throw new SyncBusyError();
  }

  const tmpDir = tmp.dirSync({ unsafeCleanup: true });

  try {
    await setOpenJob(db, repositoryId, job.id, { status: 'running', startedAt: new Date(), completedAt: null });
    if (!repo.githubUrl) throw new Error('Repository has no GitHub URL');
    await setProgress('cloning', 'Cloning repository...');
    await onStatus('cloning');

    // Never log cloneUrl — it may contain an access token
    const accessToken = await githubToken(data.userId, repo.workspaceId);
    const cloneUrl = accessToken
      ? repo.githubUrl.replace('https://', `https://x-access-token:${accessToken}@`)
      : repo.githubUrl;

    const cloneStart = Date.now();
    try {
      await simpleGit(GIT_ENV).clone(cloneUrl, tmpDir.name, ['--depth', '1', '--single-branch']);
    } catch (err) {
      if (err instanceof Error && REFUSED.test(err.message)) throw new UnrecoverableError(REPOSITORY_UNAVAILABLE);
      throw err;
    }

    const repoGit = simpleGit(tmpDir.name);
    const sha = (await repoGit.revparse(['HEAD'])).trim();
    const branch = (await repoGit.revparse(['--abbrev-ref', 'HEAD'])).trim();
    log.info({ stage: 'clone', durationMs: Date.now() - cloneStart, sha, branch }, 'clone complete');

    await setProgress('chunking', 'Walking file tree...');
    await onStatus('chunking');

    const syncStart = Date.now();
    const result = await syncSource({ id: repositoryId, root: tmpDir.name }, {
      embedder,
      sourceRef: sha,
      maxFiles: MAX_FILES,
      onProgress: async (progress) => {
        const embedding = progress.stage === 'embed';
        await setProgress(embedding ? 'embedding' : undefined, progressMessage(progress));
        if (embedding && progress.done === 0) await onStatus('embedding', 'Generating embeddings...');
      },
    });
    if (result.status === 'busy') throw new SyncBusyError();
    log.info({
      stage: 'sync',
      durationMs: Date.now() - syncStart,
      added: result.added,
      updated: result.updated,
      removed: result.removed,
      unchanged: result.unchanged,
      skippedCount: result.skipped.length,
      chunkCount: result.chunkCount,
      embedded: result.embedded,
    }, 'sync complete');
    // The text is indexed even when embedding failed, so this is recorded either way: a
    // later embed retry makes the repository ready without syncing again.
    const indexed = {
      lastSyncedCommitSha: sha,
      defaultBranch: branch,
      fileCount: result.fileCount,
      chunkCount: result.chunkCount,
    };
    if (result.embedError) {
      await setRepo(repositoryId, indexed);
      throw new Error(result.embedError);
    }

    await setRepo(repositoryId, { ...indexed, status: 'ready', statusMessage: null, indexedAt: new Date() });
    await setJob(repositoryId, job.id, { status: 'completed', completedAt: new Date(), error: null });
    await onStatus('ready');

  } catch (err) {
    if (err instanceof SyncBusyError) {
      await waiting();
      throw err;
    }
    const message = safeErrorMessage(err);
    log.error({ errType: err instanceof Error ? err.name : typeof err, message }, 'ingestion failed');
    // BullMQ does not run an unrecoverable job again, whatever attempts it has left.
    const final = job.finalAttempt || err instanceof UnrecoverableError;
    // Together, and the repository only if the job was still open: after a settled job nothing
    // will run, and a 'pending' repository could never be retried.
    await db.transaction(async (tx) => {
      const open = await setOpenJob(tx, repositoryId, job.id, {
        status: final ? 'failed' : 'queued',
        completedAt: final ? new Date() : null,
        error: message,
      });
      if (!open && !inUse) return;
      await tx.update(repositories).set(inUse
        ? { statusMessage: null, lastError: message }
        : final
          ? { status: 'failed', statusMessage: message, lastError: message }
          : { status: 'pending', statusMessage: `Retrying after an error: ${message}`, lastError: message })
        .where(eq(repositories.id, repositoryId));
    });
    // BullMQ stores and logs this message, so it gets the safe one.
    throw err instanceof UnrecoverableError ? err : new Error(message);
  } finally {
    tmpDir.removeCallback();
  }
}

export async function retryEmbedding(
  repositoryId: string,
  // userId: whose token clones, when the repository has to be ingested again.
  job: { id?: string; finalAttempt: boolean; userId?: string },
  log: Logger = noopLog,
  embedder: Embedder = voyageEmbedder(),
): Promise<void> {
  // A repository in use (its vectors are being moved to another model) stays searchable.
  const [before] = await db
    .select({ status: repositories.status, githubUrl: repositories.githubUrl, lastSyncedAt: repositories.lastSyncedAt })
    .from(repositories)
    .where(eq(repositories.id, repositoryId));
  if (!before) {
    log.info({ repositoryId }, 'repository no longer exists, nothing to embed');
    return;
  }
  const inUse = before.status === 'ready';
  // Never synced: indexed by the previous version, without documents. Embedding what is stored
  // would leave its files and chunks as old as they are.
  if (inUse && !before.lastSyncedAt && before.githubUrl) {
    await ingestRepository({ repositoryId, userId: job.userId },
      { id: `embed-${job.id}`, finalAttempt: job.finalAttempt }, () => {}, log, embedder);
    return;
  }

  // Progress only while the repository is as this run was given it ('embedding' is what the api
  // claims a failed one with): once the job is settled, it must not look under way again.
  const given = and(eq(repositories.id, repositoryId), eq(repositories.status, inUse ? 'ready' : 'embedding'));

  try {
    const result = await embedSource(repositoryId, embedder, (progress) =>
      db.update(repositories).set({ statusMessage: progressMessage(progress) }).where(given));
    if (result.status === 'busy') throw new SyncBusyError();

    const [{ count }] = await db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(chunks)
      .where(eq(chunks.repositoryId, repositoryId));

    await setRepo(repositoryId, { status: 'ready', statusMessage: null, indexedAt: new Date(), chunkCount: count });
  } catch (err) {
    if (err instanceof SyncBusyError) throw err;
    const message = safeErrorMessage(err);
    log.error({ errType: err instanceof Error ? err.name : typeof err, message }, 'retry embedding failed');
    // Before the last attempt the repository stays in 'embedding'.
    if (inUse) await setRepo(repositoryId, { statusMessage: null });
    else if (job.finalAttempt) await setRepo(repositoryId, { status: 'failed', statusMessage: message });
    throw new Error(message);
  }
}
