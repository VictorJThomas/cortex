import { Queue, QueueEvents } from 'bullmq';
import IORedis from 'ioredis';

export type IngestionJobData = {
  repositoryId: string;
  githubUrl: string;
  githubFullName: string;
  accessToken?: string;
};

export const INGESTION_QUEUE = 'ingestion';

// Falls back to localhost so the module loads without throwing.
// The real URL must be set via REDIS_URL env var — Railway injects this automatically
// once you add a Redis service and reference it.
export const connection = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
  lazyConnect: true,     // don't connect until first command
  enableOfflineQueue: false,
  retryStrategy: (times) => Math.min(times * 200, 5000),
});

export const ingestionQueue = new Queue<IngestionJobData>(INGESTION_QUEUE, { connection });
export const ingestionQueueEvents = new QueueEvents(INGESTION_QUEUE, { connection });
