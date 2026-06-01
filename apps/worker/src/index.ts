import { Worker } from 'bullmq';
import { redisConnection, INGESTION_QUEUE, EMBED_QUEUE, type IngestionJobData, type EmbedJobData } from '@cortex/queue';
import { ingestRepository, retryEmbedding } from './ingest';

const worker = new Worker<IngestionJobData>(
  INGESTION_QUEUE,
  async (job) => {
    console.log(`[worker] starting job ${job.id} for ${job.data.githubFullName}`);
    await ingestRepository(job.data, (status, message) => {
      job.updateProgress({ status, message });
    });
    console.log(`[worker] completed job ${job.id}`);
  },
  {
    connection: redisConnection,
    concurrency: 2,
  }
);

worker.on('failed', (job, err) => {
  console.error(`[worker] job ${job?.id} failed:`, err);
});

worker.on('completed', (job) => {
  console.log(`[worker] job ${job.id} completed`);
});

const embedWorker = new Worker<EmbedJobData>(
  EMBED_QUEUE,
  async (job) => {
    console.log(`[worker] starting embed job ${job.id} for repo ${job.data.repositoryId}`);
    await retryEmbedding(job.data.repositoryId);
    console.log(`[worker] embed job ${job.id} completed`);
  },
  {
    connection: redisConnection,
    concurrency: 2,
  }
);

embedWorker.on('failed', (job, err) => {
  console.error(`[worker] embed job ${job?.id} failed:`, err);
});

embedWorker.on('completed', (job) => {
  console.log(`[worker] embed job ${job.id} completed`);
});

console.log('[worker] ready');
