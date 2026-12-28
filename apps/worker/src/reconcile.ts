// Settling a failed job happens once, against a database that may be down, in a process that may
// be exiting. This pass finds what was left behind: work that looks under way and that no job
// in the queues will ever do.
import type { Queue } from 'bullmq';
import { db, repositories, ingestionJobs, eq, and, or, inArray, asc, sql } from '@cortex/db';
import { safeErrorMessage } from '@cortex/indexer/sync';
import type { Logger } from '@cortex/shared/logger';
import { settleIngestion, settleEmbed, STOPPED, IN_PROGRESS, OPEN_JOB } from './ingest';

type LiveQueue = Pick<Queue, 'getJobs'>;

// Every state from which a job can still run.
const LIVE = ['waiting', 'paused', 'delayed', 'active', 'prioritized', 'waiting-children'] as const;

const INTERVAL_MS = 5 * 60_000;
const MARGIN_MS = 10 * 60_000;
// ioredis holds a command back until it has a connection, however long that takes.
const DEADLINE_MS = 10_000;

function answered<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Redis did not answer')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * One pass. `seen` is what the previous pass returned: a repository with no job row to tell its
 * age is settled only when two passes in a row find it as it was, so that the moment between the
 * api claiming it and queuing its job never counts.
 */
export async function reconcile(
  queues: readonly LiveQueue[],
  seen: ReadonlySet<string>,
  { marginMs = MARGIN_MS, deadlineMs = DEADLINE_MS, log }: { marginMs?: number; deadlineMs?: number; log?: Logger } = {},
): Promise<Set<string>> {
  // One repository that cannot be settled must not hold up the rest, pass after pass.
  const attempt = async (repositoryId: string, settle: () => Promise<unknown>) => {
    try {
      await settle();
      return true;
    } catch (err) {
      log?.warn({ repositoryId, message: safeErrorMessage(err) }, 'repository not settled');
      return false;
    }
  };
  // The queues first: a job that ends after this has written its last state before the reads below.
  const jobs = await answered(Promise.all(queues.map((queue) => queue.getJobs([...LIVE]))), deadlineMs);
  const live = new Set<string>(jobs.flat().map((job) => job?.data?.repositoryId));

  // Each timestamp against the clock that wrote it: the columns have no time zone, the default is
  // the server's local time and the worker's dates arrive as UTC.
  const margin = sql`make_interval(secs => ${marginMs / 1000})`;
  const rows = await db
    .select({
      id: ingestionJobs.id,
      repositoryId: ingestionJobs.repositoryId,
      jobId: ingestionJobs.bullJobId,
      old: sql<boolean>`${ingestionJobs.createdAt} < localtimestamp - ${margin}
        and coalesce(${ingestionJobs.startedAt} < (now() at time zone 'utc') - ${margin}, true)`,
    })
    .from(ingestionJobs)
    .innerJoin(repositories, eq(repositories.id, ingestionJobs.repositoryId))
    // Local sources are synced without a queue.
    .where(and(eq(repositories.kind, 'github'), inArray(ingestionJobs.status, OPEN_JOB)))
    .orderBy(asc(ingestionJobs.createdAt));
  const stuck = await db
    .select({ id: repositories.id, status: repositories.status, statusMessage: repositories.statusMessage })
    .from(repositories)
    .where(and(eq(repositories.kind, 'github'), or(
      inArray(repositories.status, IN_PROGRESS),
      and(eq(repositories.status, 'ready'), sql`${repositories.statusMessage} is not null`),
    )));

  // A row younger than the margin may still be waiting for its job to be queued.
  for (const row of rows) if (!row.old) live.add(row.repositoryId);
  const rowed = new Set<string>();
  for (const row of rows) {
    if (live.has(row.repositoryId)) continue;
    rowed.add(row.repositoryId);
    await attempt(row.repositoryId, async () => {
      if (row.jobId) return settleIngestion({ repositoryId: row.repositoryId }, row.jobId);
      // No job id to know it by, so none to queue either.
      await db.update(ingestionJobs).set({ status: 'failed', completedAt: new Date(), error: STOPPED })
        .where(and(eq(ingestionJobs.id, row.id), inArray(ingestionJobs.status, OPEN_JOB)));
    });
  }

  const next = new Set<string>();
  for (const { id, status, statusMessage } of stuck) {
    if (live.has(id)) continue;
    const key = JSON.stringify([id, status, statusMessage]);
    // Its rows were old enough, and are closed now; a nameless one did not touch the repository.
    const due = seen.has(key) || rowed.has(id);
    // Kept for the next pass until it is settled.
    if (!due || !(await attempt(id, () => settleEmbed({ repositoryId: id }, new Error('The job no longer exists'))))) next.add(key);
  }
  return next;
}

/** Runs a pass now and then every few minutes, one at a time, until stopped. */
export function startReconciling(
  queues: readonly LiveQueue[],
  { intervalMs = INTERVAL_MS, ...options }: { log: Logger; intervalMs?: number; marginMs?: number; deadlineMs?: number },
) {
  let seen = new Set<string>();
  let running: Promise<void> | undefined;
  const run = () => {
    running ??= reconcile(queues, seen, options)
      .then((next) => { seen = next; })
      .catch((err) => {
        // "Twice in a row" starts over.
        seen = new Set();
        options.log.warn({ message: safeErrorMessage(err) }, 'reconciliation skipped');
      })
      .finally(() => { running = undefined; });
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
