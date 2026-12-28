/**
 * Context assembly (02-target-architecture.md section 5.4, ADR-011): from search results
 * to a pack. Pure: no database, network, clock or randomness. load.ts reads what evidence
 * does not carry.
 */
import type { Evidence } from '@cortex/embeddings';
import { tokenize } from '@cortex/embeddings/bm25';
import { fusedOrder } from '@cortex/embeddings/rank';
import { estimateTokens, place, renderBlock, renderPack, type Block, type View } from './render';
import {
  DEFAULT_BUDGET_TOKENS, MAX_BUDGET_TOKENS, MIN_BUDGET_TOKENS, REUSE, type Strategy,
} from './strategies';

export { estimateTokens };

export type PackSource = { sourceId: string; name: string };
/** changed: the date the file was last changed, as YYYY-MM-DD. */
export type PackFile = { sourceId: string; path: string; changed: string };

export type AssembleInput = {
  task: string;
  evidence: readonly Evidence[];
  sources: readonly PackSource[];
  files?: readonly PackFile[];
  degraded?: readonly string[];
  strategy?: Strategy;
  budgetTokens?: number;
  /** The user asked for particular projects, so no project is held to a share. */
  projectsNamed?: boolean;
  checkedSecondsAgo?: number;
  packId?: string;
};

export type Strength = Block['strength'];

type Location = {
  chunkIds: string[];
  sourceId: string;
  project: string;
  path: string;
  startLine: number;
  endLine: number;
  parts?: [number, number];
  provenance: Evidence['provenance'][];
};

export type PackItem = Location & {
  symbol: string | null;
  strength: Strength;
  reason: string;
  changed?: string;
  tokens: number;
};

export type ExclusionReason = 'weak' | 'duplicate' | 'file limit' | 'project share' | 'over budget';
export type ExcludedItem = Location & { reason: ExclusionReason; detail: string };

/** Every chunk of the evidence is in exactly one of items or excluded. No file text outside `text`. */
export type ContextPack = {
  task: string;
  strategy: string;
  budgetTokens: number;
  /** Estimated, for the whole of `text`. */
  tokens: number;
  config: Pick<Strategy, 'floor' | 'strong' | 'maxPerFile' | 'projectShare'>;
  items: PackItem[];
  excluded: ExcludedItem[];
  degraded: string[];
  text: string;
};

/** A result in the order retrieve() gave, judged. */
type Ranked = { e: Evidence; rank: number; strength: Strength };

/** One or more results that are one quote. */
type Quote = {
  members: Ranked[];
  sourceId: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  parts?: [number, number];
};

/** The order retrieve() gave, whatever order the results arrive in. */
function inOrder(evidence: readonly Evidence[]): Evidence[] {
  return [...new Map(evidence.map((e) => [e.chunkId, e])).values()]
    .sort((a, b) => a.position - b.position || fusedOrder(a, b));
}

/** Null when below the floor. A rerank score judges relevance itself, so it decides alone. */
function judge({ rerank, vector, bm25, fts }: Evidence['provenance'], words: number, strategy: Strategy): Strength | null {
  const { floor, strong } = strategy;
  if (rerank) return rerank.score < floor.rerank ? null : rerank.score >= strong.rerank ? 'strong' : 'weak';
  const similarity = vector?.similarity ?? -Infinity;
  const matched = bm25?.terms.length ?? 0;
  // A query of one word cannot be asked to match two.
  const enough = matched >= Math.max(1, Math.min(floor.terms, words));
  if (similarity >= strong.similarity || (enough && matched >= words * strong.termShare)) return 'strong';
  return similarity >= floor.similarity || enough || fts ? 'weak' : null;
}

const fileKey = (x: { sourceId: string; path: string }) => JSON.stringify([x.sourceId, x.path]);

/** Line number to text, or null when the content does not hold exactly the lines of its range. */
function numbered(q: Quote): Map<number, string> | null {
  const lines = q.content.split('\n');
  return lines.length === q.endLine - q.startLine + 1 ? new Map(lines.map((line, i) => [q.startLine + i, line])) : null;
}

const quoteOf = (item: Ranked): Quote => ({
  members: [item], sourceId: item.e.sourceId, path: item.e.path,
  startLine: item.e.startLine, endLine: item.e.endLine, content: item.e.content,
});

const bestRank = (q: Quote) => Math.min(...q.members.map((m) => m.rank));

/** Consecutive parts of one long line are its text again, in order. */
function joinParts(items: Ranked[]): Quote[] {
  const quotes: Quote[] = [];
  for (const item of [...items].sort((a, b) => a.e.part - b.e.part || a.rank - b.rank)) {
    const last = quotes.at(-1);
    const { part } = item.e;
    if (last?.parts && part <= last.parts[1] + 1) {
      last.members.push(item);
      if (part > last.parts[1]) {
        last.content += item.e.content;
        last.parts[1] = part;
      }
    } else {
      quotes.push({ ...quoteOf(item), parts: [part, part] });
    }
  }
  return quotes;
}

/**
 * Overlapping ranges of one file become one quote. A range that disagrees with a better
 * one about a shared line stays on its own: the two cannot be spliced.
 */
function mergeRanges(items: Ranked[]): Quote[] {
  let quotes: Quote[] = [];
  for (const item of items) {
    const added = quoteOf(item);
    const lines = numbered(added);
    const overlapping = lines
      ? quotes.filter((q) => q.startLine <= added.endLine && q.endLine >= added.startLine && numbered(q))
      : [];
    const differs = overlapping.some((q) => [...numbered(q)!].some(([n, text]) => lines!.has(n) && lines!.get(n) !== text));
    if (differs || !overlapping.length) {
      quotes.push(added);
    } else {
      const all = new Map([...overlapping.flatMap((q) => [...numbered(q)!]), ...lines!]);
      const startLine = Math.min(added.startLine, ...overlapping.map((q) => q.startLine));
      const endLine = Math.max(added.endLine, ...overlapping.map((q) => q.endLine));
      quotes = quotes.filter((q) => !overlapping.includes(q));
      quotes.push({
        ...added,
        members: [...overlapping.flatMap((q) => q.members), item],
        startLine,
        endLine,
        content: Array.from({ length: endLine - startLine + 1 }, (_, i) => all.get(startLine + i)).join('\n'),
      });
    }
  }
  return quotes;
}

/** A quote's text, and that of each chunk in it. */
const textsOf = (q: Quote) => new Set([q.content, ...q.members.map((m) => m.e.content)]);

/** Pieces of one line that are equal are both part of its text, not copies. */
const sameLine = (a: Quote, b: Quote) =>
  !!a.parts && !!b.parts && fileKey(a) === fileKey(b) && a.startLine === b.startLine;

/** Ranges of one file that could not be merged. */
const overlaps = (a: Quote, b: Quote) =>
  !a.parts && !b.parts && fileKey(a) === fileKey(b) && a.startLine <= b.endLine && a.endLine >= b.startLine;

const ordinal = (n: number) => {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${tail}`;
};

/** Says how the search really ranked it. */
export function reasonFor(provenance: readonly Evidence['provenance'][]): string {
  const terms = [...new Set(provenance.flatMap((p) => p.bm25?.terms ?? []))].slice(0, 6);
  const meaning = Math.min(...provenance.map((p) => p.vector?.rank ?? Infinity));
  const reranked = Math.min(...provenance.map((p) => p.rerank?.rank ?? Infinity));
  return [
    terms.length && `matched ${terms.map((term) => `"${term}"`).join(', ')}`,
    meaning < Infinity && `${ordinal(meaning)} by meaning`,
    reranked < Infinity && `reranked ${ordinal(reranked)}`,
  ].filter(Boolean).join('; ') || 'matched by keywords';
}

export function assemble(input: AssembleInput): ContextPack {
  const {
    task, evidence, sources, files = [], degraded = [], strategy = REUSE,
    projectsNamed = false, checkedSecondsAgo, packId,
  } = input;
  const requested = input.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  if (!Number.isInteger(requested) || requested < MIN_BUDGET_TOKENS) {
    throw new RangeError(`budgetTokens must be an integer of at least ${MIN_BUDGET_TOKENS}`);
  }
  const budgetTokens = Math.min(requested, MAX_BUDGET_TOKENS);

  const names = new Map(sources.map((s) => [s.sourceId, s.name]));
  const project = (sourceId: string) => names.get(sourceId) ?? sourceId;
  const changed = new Map(files.map((f) => [fileKey(f), f.changed]));
  const excluded: ExcludedItem[] = [];

  const location = (q: Quote): Location => ({
    chunkIds: q.members.map((m) => m.e.chunkId),
    sourceId: q.sourceId,
    project: project(q.sourceId),
    path: q.path,
    startLine: q.startLine,
    endLine: q.endLine,
    ...(q.parts && { parts: q.parts }),
    provenance: q.members.map((m) => m.e.provenance),
  });
  const exclude = (q: Quote, reason: ExclusionReason, detail: string = reason) =>
    excluded.push({ ...location(q), reason, detail });
  const where = (q: Quote) => `${project(q.sourceId)}: ${place(q)}`;

  // Drop what is below the floor.
  const words = new Set(tokenize(task.replaceAll('\0', ''))).size;
  const byFile = new Map<string, Ranked[]>();
  inOrder(evidence).forEach((e, rank) => {
    const strength = judge(e.provenance, words, strategy);
    const item: Ranked = { e, rank, strength: strength ?? 'weak' };
    if (!strength) return void exclude(quoteOf(item), 'weak', 'below the relevance floor');

    const file = byFile.get(fileKey(e));
    if (file) file.push(item);
    else byFile.set(fileKey(e), [item]);
  });

  const quotes: Quote[] = [];
  for (const items of byFile.values()) {
    const lines = new Map<number, Ranked[]>();
    const whole: Ranked[] = [];
    for (const item of items) {
      if (!item.e.cut) whole.push(item);
      else lines.set(item.e.startLine, [...(lines.get(item.e.startLine) ?? []), item]);
    }
    quotes.push(...mergeRanges(whole), ...[...lines.values()].flatMap(joinParts));
  }
  quotes.sort((a, b) => bestRank(a) - bestRank(b));

  // A project has something of its own when a quote of it is not a copy of a better one. The
  // file limit leaves every project at least one, so it does not change the count.
  const known = new Set<string>();
  const projects = new Set<string>();
  // Text to the quotes that have it, best first.
  const places = new Map<string, Quote[]>();
  for (const quote of quotes) {
    if (!known.has(quote.content)) projects.add(quote.sourceId);
    for (const text of textsOf(quote)) known.add(text);
    const same = places.get(quote.content);
    if (same) same.push(quote);
    else places.set(quote.content, [quote]);
  }
  const projectShare = projectsNamed || projects.size < 2 ? null : strategy.projectShare;

  // Fill in rank order. Copies and the file limit are judged against what was admitted, so
  // that nothing is left out in favour of something that is not in the pack either.
  const view: View = {
    task, blocks: [], degraded, pointers: [], unlisted: 0,
    tokens: budgetTokens, budgetTokens, checkedSecondsAgo, packId,
  };
  const items: PackItem[] = [];
  const perProject = new Map<string, number>();
  const perFile = new Map<string, number>();
  const admitted: Quote[] = [];
  const shown = new Map<string, Quote>();
  const share = projectShare === null ? Infinity : Math.floor(projectShare * budgetTokens);
  for (const quote of quotes) {
    const key = fileKey(quote);
    const original = shown.get(quote.content);
    if (original && !sameLine(original, quote)) {
      exclude(quote, 'duplicate', `same text as ${where(original)}`);
      continue;
    }
    const clash = admitted.find((other) => overlaps(other, quote));
    if (clash) {
      exclude(quote, 'duplicate', `overlaps ${where(clash)} with different text`);
      continue;
    }
    const inFile = perFile.get(key) ?? 0;
    if (inFile >= strategy.maxPerFile) {
      exclude(quote, 'file limit', `already ${inFile} items from this file`);
      continue;
    }
    const alsoAt = [...textsOf(quote)].flatMap((text) => places.get(text) ?? [])
      .filter((other) => other !== quote && !sameLine(other, quote))
      .map((other) => location(other));
    const members = [...quote.members].sort((a, b) => a.e.startLine - b.e.startLine || a.rank - b.rank);
    const block: Block = {
      sourceId: quote.sourceId,
      project: project(quote.sourceId),
      path: quote.path,
      startLine: quote.startLine,
      endLine: quote.endLine,
      parts: quote.parts,
      content: quote.content,
      symbol: [...new Set(members.flatMap((m) => m.e.symbol ?? []))].join(', ') || null,
      strength: quote.members.some((m) => m.strength === 'strong') ? 'strong' : 'weak',
      reason: reasonFor([...quote.members].sort((a, b) => a.rank - b.rank).map((m) => m.e.provenance)),
      changed: changed.get(key),
      alsoAt,
    };
    const tokens = estimateTokens(renderBlock(block, quotes.length));
    const used = perProject.get(quote.sourceId) ?? 0;
    if (used + tokens > share) {
      exclude(quote, 'project share', 'project share used');
      continue;
    }
    // Room is kept for the line that counts what could not be listed.
    const trial = renderPack({ ...view, blocks: [...view.blocks, block], unlisted: evidence.length });
    if (estimateTokens(trial) > budgetTokens) {
      exclude(quote, 'over budget');
      continue;
    }
    perProject.set(quote.sourceId, used + tokens);
    perFile.set(key, inFile + 1);
    admitted.push(quote);
    for (const text of textsOf(quote)) if (!shown.has(text)) shown.set(text, quote);
    view.blocks.push(block);
    items.push({
      ...location(quote),
      symbol: block.symbol,
      strength: block.strength,
      reason: block.reason,
      ...(block.changed && { changed: block.changed }),
      tokens,
    });
  }

  if (!view.blocks.length) {
    const dropped = excluded.length;
    if (!dropped) view.nothing = 'Nothing relevant found: the search returned no results.';
    else if (excluded.every((e) => e.reason === 'weak')) {
      view.nothing = `Nothing relevant found: ${dropped} ${dropped === 1 ? 'result was' : 'results were'} below the relevance floor.`;
    }
  }

  // Pointers to what did not fit, as many as there is room for.
  const pointers = excluded
    .filter((e) => e.reason === 'over budget' || e.reason === 'project share')
    .map((e) => ({ ...e, why: e.detail }));
  view.unlisted = pointers.length;
  for (let listed = 1; listed <= Math.min(pointers.length, strategy.maxPointers); listed++) {
    const next = { ...view, pointers: pointers.slice(0, listed), unlisted: pointers.length - listed };
    if (estimateTokens(renderPack(next)) > budgetTokens) break;
    Object.assign(view, next);
  }

  // The header states the size of the text it is part of. Starting high, this only descends.
  let text = renderPack(view);
  while (estimateTokens(text) !== view.tokens) {
    view.tokens = estimateTokens(text);
    text = renderPack(view);
  }

  return {
    task,
    strategy: strategy.name,
    budgetTokens,
    tokens: view.tokens,
    config: { floor: strategy.floor, strong: strategy.strong, maxPerFile: strategy.maxPerFile, projectShare },
    // In the order of the text.
    items: [...new Set(items.map((i) => i.sourceId))].flatMap((id) => items.filter((i) => i.sourceId === id)),
    excluded,
    degraded: [...degraded],
    text,
  };
}
