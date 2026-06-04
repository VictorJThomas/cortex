import { Queue, QueueEvents } from 'bullmq';
import type { ConnectionOptions } from 'bullmq';

export type IngestionJobData = {
  repositoryId: string;
  githubUrl: string;
  githubFullName: string;
  accessToken?: string;
};

export const INGESTION_QUEUE = 'ingestion';

function getConnectionOptions(): ConnectionOptions {
  const url = process.env.REDIS_URL;
  if (!url) {
    console.error('[queue] REDIS_URL is not set — falling back to localhost:6379');
    return { host: 'localhost', port: 6379 };
  }
  try {
    const parsed = new URL(url);
    return {
      host: parsed.hostname,
      port: parseInt(parsed.port || '6379', 10),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls: parsed.protocol === 'rediss:' ? {} : undefined,
    };
  } catch {
    console.error('[queue] Failed to parse REDIS_URL:', url);
    return { host: 'localhost', port: 6379 };
  }
}

export const redisConnection: ConnectionOptions = getConnectionOptions();

export const ingestionQueue = new Queue<IngestionJobData>(INGESTION_QUEUE, {
  connection: redisConnection,
});
export const ingestionQueueEvents = new QueueEvents(INGESTION_QUEUE, {
  connection: redisConnection,
});

export type EmbedJobData = {
  repositoryId: string;
};

export const EMBED_QUEUE = 'embed';

export const embedQueue = new Queue<EmbedJobData>(EMBED_QUEUE, {
  connection: redisConnection,
});
