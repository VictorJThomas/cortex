import pRetry, { AbortError } from 'p-retry';
import { EMBED_MODEL, PREVIOUS_EMBED_MODEL, RERANK_MODEL } from '@cortex/shared/voyage-models';
import { packBatches } from '@cortex/shared/voyage-batches';

export { estimateTokens, packBatches } from '@cortex/shared/voyage-batches';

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
  usage?: { total_tokens: number };
}

/** The tokens Voyage counted for one request: null when it failed or was answered without them. */
type EmbedModel = typeof EMBED_MODEL | typeof PREVIOUS_EMBED_MODEL;
export type VoyageUsage = {
  model: EmbedModel | typeof RERANK_MODEL;
  tokens: number | null;
  /** Only without tokens: the provider refused the request in a way it does not bill. */
  unbilled?: boolean;
  /** The texts or documents of the request, to estimate what it may cost when no tokens are known. */
  input: string[];
};

export type VoyageCall = {
  /** Told of every request that was sent, a failed one included, since it may be billed. */
  onUsage?: (usage: VoyageUsage) => void;
  /**
   * Asked before each request, retries and split halves included, with the texts or documents
   * it would send. Throwing stops it unsent.
   */
  beforeRequest?: (input?: string[]) => Promise<void>;
};

export type VoyageEmbedCall = VoyageCall;

const VOYAGE_EMBED_URL = 'https://api.voyageai.com/v1/embeddings';
const VOYAGE_RERANK_URL = 'https://api.voyageai.com/v1/rerank';
const EMBED_DIM = 1024;
export class VoyageError extends Error {
  constructor(message: string, readonly status: number, readonly overTokenLimit = false) {
    super(message);
    this.name = 'VoyageError';
  }
}

// What a person can do about a status. It reaches `cortex status` and the web page.
const HINTS: Record<number, string> = {
  401: 'the API key was rejected, check VOYAGE_API_KEY',
  402: 'the Voyage account needs its billing set up',
  429: 'rate limit reached, try again later',
};

// The provider's answer can quote what was sent, and errors are stored and printed: the message
// holds the status only. A request the provider refuses will be refused again; only a rate limit passes.
function failure(label: string, status: number, body: string): Error {
  const hint = HINTS[status] ? `: ${HINTS[status]}` : '';
  const error = new VoyageError(`Voyage ${label} ${status}${hint}`, status, /max allowed tokens/i.test(body));
  return status >= 400 && status < 500 && status !== 429 ? new AbortError(error) : error;
}

export type VoyageOptions = {
  /** Per request. */
  timeoutMs?: number;
  retries?: number;
  /** Only to compare models: stored vectors are always of the default. */
  embedModel?: EmbedModel;
};

function isTokenLimitError(err: unknown): boolean {
  return err instanceof VoyageError && err.overTokenLimit;
}

export class VoyageClient {
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly embedModel: EmbedModel;
  private readonly retry: { retries: number; minTimeout: number; factor: number };

  // The defaults suit indexing, which can wait. A search passes shorter ones.
  constructor(apiKey: string, { timeoutMs = 60_000, retries = 3, embedModel = EMBED_MODEL }: VoyageOptions = {}) {
    this.apiKey = apiKey;
    this.embedModel = embedModel;
    this.timeoutMs = timeoutMs;
    this.retry = { retries, minTimeout: 1000, factor: 2 };
  }

  private async post<T extends { usage?: { total_tokens: number } }>(
    label: 'embed' | 'rerank',
    body: { input: string[]; input_type: EmbedInputType } | { query: string; documents: string[]; top_k: number },
    onUsage: VoyageCall['onUsage'],
  ): Promise<T> {
    const [url, model] = label === 'embed'
      ? [VOYAGE_EMBED_URL, this.embedModel] as const
      : [VOYAGE_RERANK_URL, RERANK_MODEL] as const;
    const input = 'input' in body ? body.input : body.documents;
    let data: T;
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ ...body, model }),
      });
      if (!res.ok) throw failure(label, res.status, await res.text());
      // The parser's message quotes the reply.
      data = await res.json().catch((err: Error) => {
        throw err instanceof SyntaxError ? new VoyageError(`Voyage ${label}: unreadable reply`, res.status) : err;
      }) as T;
    } catch (err) {
      const cause = err instanceof AbortError ? err.originalError : err;
      onUsage?.({
        model,
        tokens: null,
        unbilled: cause instanceof VoyageError && (cause.status === 429 || cause.overTokenLimit),
        input,
      });
      throw err;
    }
    onUsage?.({ model, tokens: data.usage?.total_tokens ?? null, input });
    return data;
  }

  async embed(
    texts: string[],
    inputType: EmbedInputType = 'document',
    call: VoyageEmbedCall = {},
  ): Promise<number[][]> {
    if (texts.length === 0) return [];

    const batches = packBatches(texts);
    const results: number[][] = [];
    for (const batch of batches) {
      const embeddings = await this.embedBatch(batch, inputType, call);
      results.push(...embeddings);
    }
    return results;
  }

  // Embeds a single batch, returning embeddings aligned to the input order.
  // If Voyage rejects the batch for exceeding its token limit (our estimate ran
  // over the real count), the batch is split in half and each half retried —
  // guaranteeing forward progress regardless of estimation accuracy.
  // This is the one case where a batch is more than one request: the rejected one was not billed,
  // but the halves are returned together, so if one fails the other's vectors are paid and lost.
  private async embedBatch(batch: string[], inputType: EmbedInputType, call: VoyageEmbedCall): Promise<number[][]> {
    try {
      const data = await pRetry(
        async () => {
          // A refusal is final, so it is not retried.
          await call.beforeRequest?.(batch).catch((err: Error) => { throw new AbortError(err); });
          // A token-limit failure is a 400, so it is not retried and falls through to splitting.
          return this.post<EmbedResponse>(
            'embed', { input: batch, input_type: inputType } satisfies Omit<EmbedRequest, 'model'>, call.onUsage);
        },
        this.retry,
      );

      const out: number[][] = new Array(batch.length);
      for (const item of data.data) {
        if (item.embedding.length !== EMBED_DIM) {
          throw new Error(`Expected ${EMBED_DIM}-dim embedding, got ${item.embedding.length}`);
        }
        out[item.index] = item.embedding;
      }
      return out;
    } catch (err) {
      if (batch.length > 1 && isTokenLimitError(err)) {
        const mid = Math.floor(batch.length / 2);
        const [left, right] = await Promise.all([
          this.embedBatch(batch.slice(0, mid), inputType, call),
          this.embedBatch(batch.slice(mid), inputType, call),
        ]);
        return [...left, ...right];
      }
      throw err;
    }
  }

  async rerank(
    query: string,
    documents: string[],
    topK: number,
    call: VoyageCall = {},
  ): Promise<{ index: number; score: number; document: string }[]> {
    if (documents.length === 0) return [];

    const data = await pRetry(
      async () => {
        await call.beforeRequest?.(documents).catch((err: Error) => { throw new AbortError(err); });
        return this.post<RerankResponse>('rerank', { query, documents, top_k: topK }, call.onUsage);
      },
      this.retry,
    );

    return data.data.map((d) => ({
      index: d.index,
      score: d.relevance_score,
      document: d.document,
    }));
  }
}
