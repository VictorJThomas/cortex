// Golden anchors name a passage by file path and quote, so that they survive re-indexing.
// They are resolved to the current chunks each time an eval runs.
import { db, chunks, documents, evalDatasets, evalExamples, and, asc, eq, inArray } from '@cortex/db';

export type GoldenAnchor = { path: string; quote: string };

/** "ambiguous": the quote occurs more than once, so it does not say which passage is meant. */
export type UnresolvedAnchor = GoldenAnchor & { reason: 'not found' | 'ambiguous' };

export type Gold = {
  targets: Set<string>[]; // one set of relevant chunk ids per anchor
  unresolved: UnresolvedAnchor[];
  missingChunkIds: string[]; // golden chunk ids that are no longer indexed
  files: string[];
};

type ExampleGold = {
  id: string;
  goldenAnchors: unknown;
  goldenChunkIds: string[] | null;
  goldenFiles: string[] | null;
};

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

function parseAnchors(exampleId: string, value: unknown): GoldenAnchor[] {
  if (value == null) return [];
  const valid = Array.isArray(value) && value.every(
    (a) => typeof a?.path === 'string' && typeof a?.quote === 'string' && normalize(a.quote) !== '',
  );
  if (!valid) throw new Error(`Example ${exampleId}: golden_anchors must be a list of { path, quote }`);
  return value as GoldenAnchor[];
}

type Position = { line: number; col: number }; // line is 1-based, col 0-based
type Match = { first: Position; last: Position };

const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_$]/u.test(char);

/** Every occurrence of the quote at token boundaries, ignoring differences in whitespace. */
function findQuote(lines: string[], quote: string): Match[] {
  let text = '';
  const positions: Position[] = []; // where each character of text comes from
  lines.forEach((line, i) => {
    for (const token of line.matchAll(/\S+/g)) {
      if (text) {
        text += ' ';
        positions.push(positions[positions.length - 1]);
      }
      for (let j = 0; j < token[0].length; j++) positions.push({ line: i + 1, col: token.index + j });
      text += token[0];
    }
  });

  const needle = normalize(quote);
  const found: Match[] = [];
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    // "retries" must not match inside "maxRetries".
    if (isWordChar(needle[0]) && isWordChar(text[at - 1])) continue;
    if (isWordChar(needle[needle.length - 1]) && isWordChar(text[end])) continue;
    found.push({ first: positions[at], last: positions[end - 1] });
  }
  return found;
}

async function loadFile(repositoryId: string, path: string) {
  const rows = await db.select({
    id: chunks.id, startLine: chunks.startLine, endLine: chunks.endLine, part: chunks.part, content: chunks.content,
  }).from(chunks)
    .where(and(eq(chunks.repositoryId, repositoryId), eq(chunks.filePath, path)))
    .orderBy(asc(chunks.startLine), asc(chunks.part));
  const [document] = await db.select({ content: documents.content }).from(documents)
    .where(and(eq(documents.repositoryId, repositoryId), eq(documents.path, path))).limit(1);
  if (document) return { lines: document.content.split(/\r?\n/), rows };

  const lines: string[] = [];
  for (const row of rows) {
    // The pieces of one long line are exact slices of it, so they join with nothing in between.
    if (row.part > 0) lines[row.startLine - 1] = (lines[row.startLine - 1] ?? '') + row.content;
    else row.content.split('\n').forEach((line, i) => { lines[row.startLine - 1 + i] = line; });
  }
  // Blank lines between chunks leave holes.
  return { lines: Array.from(lines, (line) => line ?? ''), rows };
}

/** Ids of the chunks that hold any of the matched text. */
function overlapping({ lines, rows }: Awaited<ReturnType<typeof loadFile>>, { first, last }: Match): Set<string> {
  const ids = new Set<string>();
  const cursor = new Map<number, number>(); // end of the previous part, per line split into parts
  for (const row of rows) {
    const isPart = row.part > 0 || rows.some((other) => other.startLine === row.startLine && other.part > 0);
    if (!isPart) {
      if (row.startLine <= last.line && row.endLine >= first.line) ids.add(row.id);
      continue;
    }
    // A part holds only a slice of its line.
    const from = lines[row.startLine - 1].indexOf(row.content, cursor.get(row.startLine) ?? 0);
    if (from === -1) continue;
    const to = from + row.content.length;
    cursor.set(row.startLine, to);
    const startsBeforeEnd = row.startLine < last.line || (row.startLine === last.line && from <= last.col);
    const endsAfterStart = row.startLine > first.line || (row.startLine === first.line && to > first.col);
    if (startsBeforeEnd && endsAfterStart) ids.add(row.id);
  }
  return ids;
}

export async function resolveAnchors(repositoryId: string, anchors: GoldenAnchor[]) {
  const resolved: { anchor: GoldenAnchor; chunkIds: Set<string> }[] = [];
  const unresolved: UnresolvedAnchor[] = [];
  for (const anchor of anchors) {
    const file = await loadFile(repositoryId, anchor.path);
    const matches = findQuote(file.lines, anchor.quote);
    if (matches.length > 1) {
      unresolved.push({ ...anchor, reason: 'ambiguous' });
      continue;
    }
    const chunkIds = matches.length === 1 ? overlapping(file, matches[0]) : new Set<string>();
    if (chunkIds.size > 0) resolved.push({ anchor, chunkIds });
    else unresolved.push({ ...anchor, reason: 'not found' });
  }
  return { resolved, unresolved };
}

/** Anchors when the example has them, else its golden chunk ids, each counted as one anchor. */
export async function resolveGold(repositoryId: string, example: ExampleGold): Promise<Gold> {
  const anchors = parseAnchors(example.id, example.goldenAnchors);
  if (anchors.length === 0) {
    const ids = example.goldenChunkIds ?? [];
    const rows = ids.length === 0 ? [] : await db.select({ id: chunks.id }).from(chunks)
      .where(and(eq(chunks.repositoryId, repositoryId), inArray(chunks.id, ids)));
    const indexed = new Set(rows.map((r) => r.id));
    const missingChunkIds = ids.filter((id) => !indexed.has(id));
    // After a re-index the ids are gone: scoring them would record misses that did not happen.
    const targets = missingChunkIds.length > 0 ? [] : ids.map((id) => new Set([id]));
    return { targets, unresolved: [], missingChunkIds, files: example.goldenFiles ?? [] };
  }
  const { resolved, unresolved } = await resolveAnchors(repositoryId, anchors);
  return {
    targets: resolved.map((r) => r.chunkIds),
    unresolved,
    missingChunkIds: [],
    files: [...(example.goldenFiles ?? []), ...resolved.map((r) => r.anchor.path)],
  };
}

/**
 * Writes anchors for examples that only name chunk ids, while those chunks still exist.
 * An example is skipped if a chunk is missing or its text would not resolve to one place:
 * partial anchors would change what the example asks for.
 */
export async function deriveAnchors(datasetId: string) {
  const [dataset] = await db.select().from(evalDatasets).where(eq(evalDatasets.id, datasetId)).limit(1);
  if (!dataset) throw new Error(`Dataset not found: ${datasetId}`);
  const examples = await db.select().from(evalExamples).where(eq(evalExamples.datasetId, datasetId));

  let derived = 0;
  const skipped: string[] = [];
  for (const example of examples) {
    const ids = [...new Set(example.goldenChunkIds ?? [])];
    if (ids.length === 0 || parseAnchors(example.id, example.goldenAnchors).length > 0) continue;
    const rows = await db.select({ path: chunks.filePath, quote: chunks.content }).from(chunks)
      .where(and(eq(chunks.repositoryId, dataset.repositoryId), inArray(chunks.id, ids)));
    const usable = rows.length === ids.length && rows.every((r) => normalize(r.quote))
      && (await resolveAnchors(dataset.repositoryId, rows)).unresolved.length === 0;
    if (!usable) {
      skipped.push(example.id);
      continue;
    }
    // The whole chunk is the quote: a shorter one could also match somewhere else in the file.
    await db.update(evalExamples).set({ goldenAnchors: rows }).where(eq(evalExamples.id, example.id));
    derived++;
  }
  return { derived, skipped };
}
