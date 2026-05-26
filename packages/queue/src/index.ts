import { Queue, QueueEvents } from 'bullmq';
import IORedis from 'ioredis';

export const connection = new IORedis(process.env.REDIS_URL!, {
  maxRetriesPerRequest: null, // required by BullMQ
});

export type IngestionJobData = {
  repositoryId: string;
  githubUrl: string;
  githubFullName: string;
  accessToken?: string; // for private repos via user's OAuth token
};

export const INGESTION_QUEUE = 'ingestion';

export const ingestionQueue = new Queue<IngestionJobData>(INGESTION_QUEUE, { connection });
export const ingestionQueueEvents = new QueueEvents(INGESTION_QUEUE, { connection });