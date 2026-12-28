// What Voyage was paid for, kept so that it is paid once: vectors and rerank replies, by a hash
// of what was sent. It holds no file text. These vectors never enter the database, so the ones
// the product searches are untouched.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { estimateTokens, packBatches, type Voyage } from '@cortex/embeddings';
import { voyageCost, type VoyageModel } from '@cortex/shared/pricing';
import { RERANK_MODEL } from '@cortex/shared/voyage-models';

type Ranked = { index: number; score: number };
/** ms: how long the request that paid for it took, so that a replay reports a real latency. */
type Entry = { k: string; ms: number; v?: string; r?: Ranked[] };

/** How far past its estimate a run may spend. The estimate is made from characters, not tokens. */
export const COST_MARGIN = 0.25;

/** What every request of a run is checked against. */
export type Guard = {
  /** USD. */
  limit: number;
  spent: number;
  /** A request reported no tokens, so `spent` counts its estimate. */
  unknown: boolean;
  /** Why a request was refused: the run ends with it. */
  refused: Error | null;
  /** Throws when nothing more may be sent. */
  confirm: () => void;
};
export const newGuard = (estimate: number, confirm: () => void = () => {}): Guard =>
  ({ limit: estimate * (1 + COST_MARGIN), spent: 0, unknown: false, refused: null, confirm });

// Line by line: the file of a large index is longer than a string may be.
function* lines(file: string): Generator<string> {
  let handle: number;
  try {
    handle = openSync(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  try {
    const buffer = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder('utf8');
    let rest = '';
    for (let read = readSync(handle, buffer); read > 0; read = readSync(handle, buffer)) {
      const parts = (rest + decoder.write(buffer.subarray(0, read))).split('\n');
      rest = parts.pop()!;
      yield* parts;
    }
    yield rest + decoder.end();
  } finally {
    closeSync(handle);
  }
}

export function openCache(dir: string) {
  const file = join(dir, 'voyage.jsonl');
  const entries = new Map<string, Entry>();
  for (const line of lines(file)) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Entry;
      entries.set(entry.k, entry);
    } catch {
      // A line cut short by a crash is paid for again.
      process.stderr.write('Skipped an unreadable line of the benchmark cache\n');
    }
  }
  return {
    get: (key: string) => entries.get(key),
    put(added: Entry[]) {
      mkdirSync(dir, { recursive: true });
      // On lines of their own, also after one that was cut short.
      appendFileSync(file, `\n${added.map((e) => JSON.stringify(e)).join('\n')}\n`);
      for (const entry of added) entries.set(entry.k, entry);
    },
    /** Embeddings a plan has counted already: each is paid once, whichever row needs it first. */
    planned: new Set<string>(),
  };
}
export type Cache = ReturnType<typeof openCache>;

/** Spent, or in a plan expected, since the meter was made. */
export type Meter = { usd: number; unknown: boolean; replayedMs: number };
export const newMeter = (): Meter => ({ usd: 0, unknown: false, replayedMs: 0 });

const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const encode = (vector: number[]) => Buffer.from(new Float32Array(vector).buffer).toString('base64');
function decode(text: string): number[] {
  const bytes = Buffer.from(text, 'base64');
  return Array.from({ length: bytes.length / 4 }, (_, i) => bytes.readFloatLE(i * 4));
}

/**
 * A Voyage that answers from the cache. With `live` null it only plans: nothing is sent, what
 * is missing is priced from an estimate of its tokens, and the answers are placeholders.
 */
export function cachedVoyage(
  cache: Cache, model: VoyageModel, live: Voyage | null, meter: Meter, guard: Guard = newGuard(Infinity),
): Voyage {
  const spend = (used: VoyageModel, tokens: number) => { meter.usd += voyageCost(used, tokens); };
  // What a rerank is billed for: the query with every document, and every document.
  const rerankTokens = (query: string, documents: string[]) =>
    documents.reduce((sum, d) => sum + estimateTokens(query) + estimateTokens(d), 0);

  /** What the requests of one call may do: asked before every attempt, told what each one used. */
  function requests(used: VoyageModel, estimatedTokens: (input: string[]) => number) {
    return {
      async beforeRequest(input: string[] = []) {
        try {
          guard.confirm();
          // The tolerance is for the rounding of the sums.
          if (guard.spent + voyageCost(used, estimatedTokens(input)) > guard.limit + 1e-12) {
            throw new Error(`Stopped: the next request would take the spend more than ${COST_MARGIN * 100}% above the estimate`);
          }
        } catch (err) {
          guard.refused = err as Error;
          throw err;
        }
      },
      onUsage({ tokens, unbilled, input }: { tokens: number | null; unbilled?: boolean; input: string[] }) {
        if (unbilled) return;
        // Not known, so it may have been billed: its estimate counts as spent.
        const cost = voyageCost(used, tokens ?? estimatedTokens(input));
        guard.spent += cost;
        if (tokens === null) meter.unknown = guard.unknown = true;
        else meter.usd += cost;
      },
    };
  }

  return {
    async embed(texts, inputType = 'document') {
      const keys = texts.map((text) => hash('embed', model, inputType, text));
      const missing = new Map<string, string>();
      keys.forEach((k, i) => {
        const hit = cache.get(k);
        if (!hit) missing.set(k, texts[i]);
        // Only a query is timed: the documents are embedded before any search.
        else if (inputType === 'query') meter.replayedMs += hit.ms;
      });
      if (!live) {
        for (const [k, text] of missing) {
          if (!cache.planned.has(k)) spend(model, estimateTokens(text));
          cache.planned.add(k);
        }
        return keys.map((k) => {
          const hit = cache.get(k);
          return hit ? decode(hit.v!) : Array<number>(1024).fill(0);
        });
      }
      const todo = [...missing];
      let start = 0;
      const call = requests(model, (input) => input.reduce((sum, text) => sum + estimateTokens(text), 0));
      // Stored batch by batch: a failure discards nothing that was paid for.
      for (const batch of packBatches(todo.map(([, text]) => text))) {
        await call.beforeRequest(batch);
        const began = performance.now();
        const vectors = await live.embed(batch, inputType, call);
        const ms = Math.round(performance.now() - began);
        cache.put(vectors.map((vector, i) => ({ k: todo[start + i][0], ms, v: encode(vector) })));
        start += batch.length;
      }
      return keys.map((k) => decode(cache.get(k)!.v!));
    },

    async rerank(query, documents, topK, caller) {
      const k = hash('rerank', RERANK_MODEL, query, topK, documents);
      const reply = (ranked: Ranked[]) => ranked.map((r) => ({ ...r, document: documents[r.index] }));
      const hit = cache.get(k);
      if (hit) {
        meter.replayedMs += hit.ms;
        return reply(hit.r!);
      }
      if (!live) {
        spend(RERANK_MODEL, rerankTokens(query, documents));
        return reply(documents.slice(0, topK).map((_, index) => ({ index, score: 0 })));
      }
      const own = requests(RERANK_MODEL, (input) => rerankTokens(query, input));
      // The search's own check of what may be sent holds here too.
      const beforeRequest = async (input?: string[]) => {
        await own.beforeRequest(input);
        await caller?.beforeRequest?.(input);
      };
      await beforeRequest(documents);
      const call = { onUsage: own.onUsage, beforeRequest };
      const began = performance.now();
      const ranked = (await live.rerank(query, documents, topK, call)).map(({ index, score }) => ({ index, score }));
      cache.put([{ k, ms: Math.round(performance.now() - began), r: ranked }]);
      return reply(ranked);
    },
  };
}
