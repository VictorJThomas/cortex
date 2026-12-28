import { Queue, QueueEvents } from 'bullmq';
import type { ConnectionOptions } from 'bullmq';
import { logRedisErrors } from './log-errors';
import { readRedisUrl } from './redis-url';

export { logRedisErrors };

// Ids only: the worker reads everything else, the token included, from the database.
export type IngestionJobData = {
  repositoryId: string;
  // Whose GitHub token clones it. Absent from jobs queued before this field.
  userId?: string;
};

const defaultJobOptions = { attempts: 3, backoff: { type: 'exponential', delay: 5000 } };

export const INGESTION_QUEUE = 'ingestion';

export const redisUrl = readRedisUrl();
export const redisConnection: ConnectionOptions = { url: redisUrl };

export const ingestionQueue = new Queue<IngestionJobData>(INGESTION_QUEUE, {
  connection: redisConnection,
  defaultJobOptions,
});
export const ingestionQueueEvents = new QueueEvents(INGESTION_QUEUE, {
  connection: redisConnection,
});

export type EmbedJobData = {
  repositoryId: string;
  // Whose GitHub token clones it, for a repository that has to be ingested again.
  userId?: string;
};

export const EMBED_QUEUE = 'embed';

export const embedQueue = new Queue<EmbedJobData>(EMBED_QUEUE, {
  connection: redisConnection,
  defaultJobOptions,
});

logRedisErrors(ingestionQueue, 'ingestion queue');
logRedisErrors(ingestionQueueEvents, 'ingestion queue events');
logRedisErrors(embedQueue, 'embed queue');
