/** A logged pack for a person at a terminal. Paths and names come from repositories, so all are escaped. */
import type { Evidence } from '@cortex/embeddings';
import type { LoggedItem, PackRecord } from './log';
import type { ExcludedItem } from './assemble';
import { field, place } from './render';

/** The ranks and scores the search gave each chunk. */
function ranking({ bm25, vector, fts, rerank, rrf }: Evidence['provenance']): string {
  return [
    bm25 && `keywords #${bm25.rank} (${bm25.score.toFixed(3)})`,
    vector && `meaning #${vector.rank} (${vector.similarity.toFixed(3)})`,
    fts && `full text #${fts.rank} (${fts.score.toFixed(3)})`,
    rerank && `rerank #${rerank.rank} (${rerank.score.toFixed(3)})`,
    `fused ${rrf.toFixed(4)}`,
  ].filter(Boolean).join(', ');
}

const where = (item: LoggedItem | ExcludedItem) => `${field(item.project)}: ${place(item)}`;
const ranks = (item: LoggedItem | ExcludedItem) => item.provenance.map((p) => `     Ranked: ${ranking(p)}`);

export function renderWhy(pack: PackRecord): string {
  const cost = pack.costUsd === null ? 'unknown' : `$${pack.costUsd.toFixed(6)}`;
  return [
    `Pack ${pack.id}`,
    `Task: ${field(pack.task.replace(/\s+/g, ' ').trim())}`,
    `Made ${pack.createdAt.toISOString()}, strategy ${field(pack.strategy)}, verdict ${field(pack.verdict ?? 'none')}`,
    `${pack.tokens} tokens, ${pack.latencyMs} ms, cost ${cost}`,
    `Searched: ${(pack.scope.projects ?? []).map((name) => field(name)).join(', ') || 'nothing'}`,
    `Settings: ${field(JSON.stringify(pack.config))}`,
    ...pack.degraded.map((note) => `Note: ${field(note)}`),
    '',
    `Included (${pack.items.length})`,
    ...pack.items.flatMap((item, i) => [
      `[${i + 1}] ${where(item)} ${item.strength}, ${item.tokens} tokens${item.changed ? `, changed ${field(item.changed)}` : ''}`,
      `     Why: ${field(item.reason)}`,
      ...ranks(item),
    ]),
    '',
    `Excluded (${pack.excluded.length})`,
    ...pack.excluded.flatMap((item) => [
      `- ${where(item)}`,
      `     Why not: ${item.reason === item.detail ? field(item.reason) : `${field(item.reason)}: ${field(item.detail)}`}`,
      ...ranks(item),
    ]),
  ].join('\n');
}
