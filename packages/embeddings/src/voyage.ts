import pRetry from 'p-retry';

export type EmbedInputType = 'query' | 'document';

export interface EmbedRequest {
  input: string[];
  model: string;
  input_type: EmbedInputType;
}

export interface EmbedResponse {
  data: { embedding: number[]; index: number }[];
  usage: { total_tokens: number };
}

interface RerankDocument {
  document: string;
  relevance_score: number;
  index: number;
}

interface RerankResponse {
  data: RerankDocument[];
}

const VOYAGE_EMBED_URL = 'https://api.voyageai.com/v1/embeddings';
const VOYAGE_RERANK_URL = 'https://api.voyageai.com/v1/rerank';
const EMBED_MODEL = 'voyage-code-3';
const RERANK_MODEL = 'rerank-2';
const EMBED_DIM = 1024;
const MAX_BATCH_TOKENS = 120_000;
const MAX_BATCH_SIZE = 128;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function packBatches(
  texts: string[],
  maxTokens = MAX_BATCH_TOKENS,
  maxSize = MAX_BATCH_SIZE,
): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;

  for (const text of texts) {
    const t = estimateTokens(text);
    if (current.length > 0 && (currentTokens + t > maxTokens || current.length >= maxSize)) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(text);
    currentTokens += t;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export class VoyageClient {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async embed(texts: string[], inputType: EmbedInputType = 'document'): Promise<number[][]> {
    if (texts.length === 0) return [];

    const batches = packBatches(texts);
    const results: number[][] = new Array(texts.length);
    let globalIdx = 0;

    for (const batch of batches) {
      const batchStart = globalIdx;
      const data = await pRetry(
        async () => {
          const res = await fetch(VOYAGE_EMBED_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.apiKey}`,
            },
            body: JSON.stringify({
              input: batch,
              model: EMBED_MODEL,
              input_type: inputType,
            } satisfies EmbedRequest),
          });
          if (!res.ok) {
            const err = await res.text();
            throw new Error(`Voyage embed ${res.status}: ${err}`);
          }
          return res.json() as Promise<EmbedResponse>;
        },
        { retries: 3, minTimeout: 1000, factor: 2 },
      );

      for (const item of data.data) {
        if (item.embedding.length !== EMBED_DIM) {
          throw new Error(`Expected ${EMBED_DIM}-dim embedding, got ${item.embedding.length}`);
        }
        results[batchStart + item.index] = item.embedding;
      }
      globalIdx += batch.length;
    }

    return results;
  }

  async rerank(
    query: string,
    documents: string[],
    topK: number,
  ): Promise<{ index: number; score: number; document: string }[]> {
    if (documents.length === 0) return [];

    const data = await pRetry(
      async () => {
        const res = await fetch(VOYAGE_RERANK_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            query,
            documents,
            model: RERANK_MODEL,
            top_k: topK,
          }),
        });
        if (!res.ok) {
          const err = await res.text();
          throw new Error(`Voyage rerank ${res.status}: ${err}`);
        }
        return res.json() as Promise<RerankResponse>;
      },
      { retries: 3, minTimeout: 1000, factor: 2 },
    );

    return data.data.map((d) => ({
      index: d.index,
      score: d.relevance_score,
      document: d.document,
    }));
  }
}
