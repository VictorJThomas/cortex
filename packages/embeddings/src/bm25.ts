/**
 * In-process BM25 (ADR-010). Pure: callers load the chunks and pass them in.
 * Each source has its own index; word statistics are computed at query time
 * over every index searched, so scores are comparable across sources.
 */

const K1 = 1.2;
const B = 0.75;
const SYMBOL_WEIGHT = 3;
const PATH_WEIGHT = 1;

export type Bm25Doc = { id: string; content: string; symbol?: string | null; path?: string | null };
/** terms: the query's own words whose stems the chunk has. */
export type Bm25Hit = { id: string; score: number; terms: string[] };
export type SourceIndex = {
  ids: string[];
  lengths: number[];
  totalLength: number;
  /** term -> flat [doc, frequency, doc, frequency, ...] */
  postings: Map<string, number[]>;
  /** estimated heap size, for the cache limit */
  bytes: number;
};

const STOP_WORDS = new Set(
  (
    'a an and are as at be been but by can did do does for from had has have how i if in into is it its ' +
    'me my no not of on or our should so than that the their them then there these they this those to ' +
    'was we were what when where which who why will with would you your'
  ).split(' '),
);

// A run of letters and digits, joined by "_", "." or "-" when more follows.
const IDENTIFIER = /[\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*/gu;
// camelCase, HTTPServer, and letter/digit boundaries.
const BOUNDARY =
  /(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u;

// Only has to map forms of a word to the same string, not to a real word.
function stem(word: string): string {
  // Compound identifiers ("loop-openai.ts") are matched as written.
  if (word.length < 4 || !/^\p{L}+$/u.test(word)) return word;
  let s = word;
  if (s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (/(?:ss|ch|sh|x)es$/.test(s)) s = s.slice(0, -2);
  else if (/[^siu]s$/.test(s)) s = s.slice(0, -1);
  if (/[aeiouy].*(?:ing|ed)$/.test(s) && s.length > 4) {
    s = s.replace(/(?:ing|ed)$/, '').replace(/([bdgmnprt])\1$/, '$1');
  }
  return s.length > 3 ? s.replace(/e$/, '') : s;
}

/** Identifiers and their parts as written, stop words left out. */
function words(text: string): string[] {
  const found: string[] = [];
  const add = (word: string) => {
    if (word && !STOP_WORDS.has(word.toLowerCase())) found.push(word);
  };

  for (const [identifier] of text.normalize('NFC').matchAll(IDENTIFIER)) {
    const segments = identifier.split(/[_.-]+/).filter(Boolean);
    if (segments.length > 1) add(identifier);
    for (const segment of segments) {
      const parts = segment.split(BOUNDARY);
      if (parts.length > 1) add(segment);
      parts.forEach(add);
    }
  }
  return found;
}

/** Used for both documents and queries. */
export function tokenize(text: string): string[] {
  return words(text).map((word) => stem(word.toLowerCase()));
}

function indexBuilder() {
  const ids: string[] = [];
  const lengths: number[] = [];
  const postings = new Map<string, number[]>();
  let totalLength = 0;
  let bytes = 0;

  const add = (doc: Bm25Doc) => {
    const at = ids.length;
    const frequencies = new Map<string, number>();
    let length = 0;
    const count = (text: string | null | undefined, weight: number) => {
      for (const term of tokenize(text ?? '')) {
        frequencies.set(term, (frequencies.get(term) ?? 0) + weight);
        length += weight;
      }
    };
    count(doc.content, 1);
    count(doc.symbol, SYMBOL_WEIGHT);
    count(doc.path, PATH_WEIGHT);

    ids.push(doc.id);
    lengths.push(length);
    totalLength += length;
    bytes += 64 + doc.id.length;
    for (const [term, frequency] of frequencies) {
      let list = postings.get(term);
      if (!list) {
        postings.set(term, (list = []));
        bytes += 100 + term.length * 2;
      }
      list.push(at, frequency);
      bytes += 20;
    }
  };

  return { add, index: (): SourceIndex => ({ ids, lengths, totalLength, postings, bytes }) };
}

export function buildIndex(docs: Bm25Doc[]): SourceIndex {
  const builder = indexBuilder();
  docs.forEach(builder.add);
  return builder.index();
}

const SLICE_MS = 10;

/** buildIndex in slices: a large source takes seconds, and a server has to keep answering. */
async function buildIndexYielding(docs: Bm25Doc[]): Promise<SourceIndex> {
  const builder = indexBuilder();
  let since = performance.now();
  for (const doc of docs) {
    builder.add(doc);
    if (performance.now() - since >= SLICE_MS) {
      await new Promise<void>((resume) => setImmediate(resume));
      since = performance.now();
    }
  }
  return builder.index();
}

/** Best first; equal scores are ordered by id. */
export function search(indexes: SourceIndex[], query: string, limit = 40): Bm25Hit[] {
  let docs = 0;
  let totalLength = 0;
  for (const index of indexes) {
    docs += index.ids.length;
    totalLength += index.totalLength;
  }
  const averageLength = totalLength / docs;
  const hits = new Map<string, Bm25Hit>();

  // Stem to the first word of the query that has it.
  const wanted = new Map<string, string>();
  for (const word of words(query)) {
    const term = stem(word.toLowerCase());
    if (!wanted.has(term)) wanted.set(term, word);
  }

  for (const [term, word] of wanted) {
    let containing = 0;
    for (const index of indexes) containing += (index.postings.get(term)?.length ?? 0) / 2;
    if (!containing) continue;
    const idf = Math.log(1 + (docs - containing + 0.5) / (containing + 0.5));

    for (const index of indexes) {
      const list = index.postings.get(term) ?? [];
      for (let i = 0; i < list.length; i += 2) {
        const at = list[i];
        const frequency = list[i + 1];
        const norm = K1 * (1 - B + (B * index.lengths[at]) / averageLength);
        const id = index.ids[at];
        let hit = hits.get(id);
        if (!hit) hits.set(id, (hit = { id, score: 0, terms: [] }));
        hit.score += (idf * frequency * (K1 + 1)) / (frequency + norm);
        hit.terms.push(word);
      }
    }
  }

  return [...hits.values()]
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}

/**
 * One index per source, rebuilt when its version changes, least recently used
 * evicted once the estimated size passes maxBytes.
 */
export function createIndexCache(maxBytes: number, onOversize?: (sourceId: string, bytes: number) => void) {
  const oversize = new Set<string>();
  // Map keeps insertion order, so the first entry is the least recently used.
  const entries = new Map<string, { version: string; index: SourceIndex }>();
  const loading = new Map<string, Promise<SourceIndex>>();
  let used = 0;

  const remove = (sourceId: string) => {
    used -= entries.get(sourceId)?.index.bytes ?? 0;
    entries.delete(sourceId);
  };

  const store = (sourceId: string, version: string, index: SourceIndex) => {
    remove(sourceId);
    // An index over the whole limit is served but not kept.
    if (index.bytes > maxBytes) {
      if (!oversize.has(sourceId)) onOversize?.(sourceId, index.bytes);
      oversize.add(sourceId);
      return;
    }
    entries.set(sourceId, { version, index });
    used += index.bytes;
    for (const oldest of entries.keys()) {
      if (used <= maxBytes) break;
      remove(oldest);
    }
  };

  return {
    get(sourceId: string, version: string, load: () => Promise<Bm25Doc[]>): Promise<SourceIndex> {
      const cached = entries.get(sourceId);
      if (cached?.version === version) {
        entries.delete(sourceId);
        entries.set(sourceId, cached);
        return Promise.resolve(cached.index);
      }

      const key = JSON.stringify([sourceId, version]);
      let pending = loading.get(key);
      if (!pending) {
        pending = load()
          .then(buildIndexYielding)
          .then((index) => {
            store(sourceId, version, index);
            return index;
          })
          .finally(() => loading.delete(key));
        loading.set(key, pending);
      }
      return pending;
    },
  };
}
