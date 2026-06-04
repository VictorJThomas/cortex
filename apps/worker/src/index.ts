import { Worker } from 'bullmq';
import { redisConnection, INGESTION_QUEUE, EMBED_QUEUE, type IngestionJobData, type EmbedJobData } from '@cortex/queue';
import { createLogger } from '@cortex/shared/logger';
import { ingestRepository, retryEmbedding } from './ingest';

// Fail loudly at boot if any secret is missing — no dev fallbacks in prod.
const REQUIRED = ['DATABASE_URL', 'REDIS_URL', 'VOYAGE_API_KEY'];
for (const k of REQUIRED) if (!process.env[k]) throw new Error(`Missing required env var: ${k}`);

const logger = createLogger('cortex-worker');

const worker = new Worker<IngestionJobData>(
  INGESTION_QUEUE,
  async (job) => {
    const jobLog = logger.child({ jobId: job.id, repositoryId: job.data.repositoryId, repo: job.data.githubFullName });
    jobLog.info('ingestion started');
    await ingestRepository(job.data, (status, message) => {
      job.updateProgress({ status, message });
    }, jobLog);
    jobLog.info('ingestion finished');
  },
  {
    connection: redisConnection,
    concurrency: 2,
  }
);

worker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, message: err.message }, 'ingestion job failed');
});

worker.on('completed', (job) => {
  logger.info({ jobId: job.id }, 'ingestion job completed');
});

const embedWorker = new Worker<EmbedJobData>(
  EMBED_QUEUE,
  async (job) => {
    const jobLog = logger.child({ jobId: job.id, repositoryId: job.data.repositoryId });
    jobLog.info('embed retry started');
    await retryEmbedding(job.data.repositoryId, jobLog);
    jobLog.info('embed retry finished');
  },
  {
    connection: redisConnection,
    concurrency: 2,
  }
);

embedWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, message: err.message }, 'embed job failed');
});

embedWorker.on('completed', (job) => {
  logger.info({ jobId: job.id }, 'embed job completed');
});

logger.info('worker ready');
