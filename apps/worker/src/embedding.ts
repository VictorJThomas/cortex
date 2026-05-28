import pLimit from 'p-limit';
import { db, chunks, eq, isNull, and, sql } from '@cortex/db';
import { VoyageClient, packBatches } from '@cortex/embeddings';

const voyage = new VoyageClient(process.env.VOYAGE_API_KEY!);
const CONCURRENCY = 3;

interface EmbedProgress {
  done: number;
  total: number;
}

type ProgressCallback = (progress: EmbedProgress) => void | Promise<void>;

export async function embedRepository(
  repositoryId: string,
  onProgress?: ProgressCallback,
): Promise<void> {
  // Fetch all unembedded chunks for this repo
  const unembedded = await db
    .select({ id: chunks.id, content: chunks.content })
    .from(chunks)
    .where(and(eq(chunks.repositoryId, repositoryId), isNull(chunks.embeddedAt)));

  if (unembedded.length === 0) {
    console.log(`[embed] no unembedded chunks for ${repositoryId}`);
    return;
  }

  console.log(`[embed] embedding ${unembedded.length} chunks for repo ${repositoryId}`);

  const texts = unembedded.map((c) => c.content);
  const batches = packBatches(texts);

  const limit = pLimit(CONCURRENCY);
  let done = 0;
  let globalIdx = 0;

  const tasks = batches.map((batch) => {
    const batchStart = globalIdx;
    const batchIds = unembedded.slice(batchStart, batchStart + batch.length).map((c) => c.id);
    globalIdx += batch.length;

    return limit(async () => {
      const embeddings = await voyage.embed(batch, 'document');

      // Batch update via UNNEST
      const ids = batchIds.map((id) => `'${id}'`).join(',');
      const vecs = embeddings.map((e) => `'[${e.join(',')}]'`).join(',');

      await db.execute(sql`
        UPDATE chunks SET
          embedding = v.embedding::vector,
          embedded_at = now()
        FROM (
          SELECT unnest(ARRAY[${sql.raw(ids)}]::uuid[]) AS id,
                 unnest(ARRAY[${sql.raw(vecs)}]::vector[]) AS embedding
        ) AS v
        WHERE chunks.id = v.id
      `);

      done += batch.length;
      if (onProgress) await onProgress({ done, total: unembedded.length });
      console.log(`[embed] ${done}/${unembedded.length} chunks embedded`);
    });
  });

  await Promise.all(tasks);
  console.log(`[embed] done — ${done} chunks embedded for repo ${repositoryId}`);
}
