import { Worker, type Job } from 'bullmq';
import { redisConnection, logRedisErrors, ingestionQueue, embedQueue, INGESTION_QUEUE, EMBED_QUEUE, type IngestionJobData, type EmbedJobData } from '@cortex/queue';
import { createLogger } from '@cortex/shared/logger';
import { ingestRepository, retryEmbedding, postponeWhenBusy, onFinalFailure, settleIngestion, settleEmbed } from './ingest';
import { withEmbeddingUsage } from './embedding';
import { startReconciling } from './reconcile';

// Fail loudly at boot if any secret is missing — no dev fallbacks in prod.
const REQUIRED = ['DATABASE_URL', 'REDIS_URL', 'VOYAGE_API_KEY'];
for (const k of REQUIRED) if (!process.env[k]) throw new Error(`Missing required env var: ${k}`);

const logger = createLogger('cortex-worker');

// attemptsMade counts the attempts before the one that is running.
const isFinalAttempt = (job: Job) => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

export const worker = new Worker<IngestionJobData>(
  INGESTION_QUEUE,
  (job, token) => postponeWhenBusy(job, token, async () => {
    const jobLog = logger.child({ jobId: job.id, repositoryId: job.data.repositoryId });
    jobLog.info('ingestion started');
    await withEmbeddingUsage(jobLog, (embedder) =>
      ingestRepository(job.data, { id: job.id!, finalAttempt: isFinalAttempt(job) }, async (status, message) => {
        await job.updateProgress({ status, message });
      }, jobLog, embedder));
    jobLog.info('ingestion finished');
  }),
  {
    connection: redisConnection,
    concurrency: 2,
  }
);

logRedisErrors(worker, 'ingestion worker');

worker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, message: err.message }, 'ingestion job failed');
});
onFinalFailure(worker, (job) => settleIngestion(job.data, job.id!), logger);

worker.on('completed', (job) => {
  logger.info({ jobId: job.id }, 'ingestion job completed');
});

export const embedWorker = new Worker<EmbedJobData>(
  EMBED_QUEUE,
  (job, token) => postponeWhenBusy(job, token, async () => {
    const jobLog = logger.child({ jobId: job.id, repositoryId: job.data.repositoryId });
    jobLog.info('embed retry started');
    await withEmbeddingUsage(jobLog, (embedder) =>
      retryEmbedding(job.data.repositoryId,
        { id: job.id, userId: job.data.userId, finalAttempt: isFinalAttempt(job) }, jobLog, embedder));
    jobLog.info('embed retry finished');
  }),
  {
    connection: redisConnection,
    concurrency: 2,
  }
);

logRedisErrors(embedWorker, 'embed worker');

embedWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, message: err.message }, 'embed job failed');
});
onFinalFailure(embedWorker, (job, err) => settleEmbed(job.data, err), logger);

embedWorker.on('completed', (job) => {
  logger.info({ jobId: job.id }, 'embed job completed');
});

const reconciler = startReconciling([ingestionQueue, embedQueue], { log: logger });
// The signal is sent again once the pass is over, so the process ends as it would have.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void reconciler.stop().finally(() => process.kill(process.pid, signal));
  });
}

logger.info('worker ready');
