import { Worker } from 'bullmq';
import { redisConnection, INGESTION_QUEUE, type IngestionJobData } from '@cortex/queue';
import { ingestRepository } from './ingest';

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

console.log('[worker] ready');
