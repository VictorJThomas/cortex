export interface ChunkResult {
  id: string;
  filePath: string;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  content: string;
  tokenCount: number | null;
  score: number;
  provenance?: { rrf: number; rerank?: { rank: number; score: number } };
}

/** The body of POST /retrieve. `degraded` names what the search had to do without. */
export function pickRetrieval(body: unknown) {
  const { results, latencyMs, degraded } = (body ?? {}) as { results?: ChunkResult[]; latencyMs?: number; degraded?: unknown };
  if (!Array.isArray(results)) return undefined;
  return {
    results,
    latencyMs: latencyMs ?? 0,
    degraded: Array.isArray(degraded) ? degraded.filter((d): d is string => typeof d === 'string' && d !== '') : [],
  };
}

/** A degraded search may not hold what its mode is named for, so the heading only says it was asked for. */
export const columnHeading = (label: string, degraded: string[]) => (degraded.length ? `${label} requested` : label);

export const scoreLabel = ({ provenance }: Partial<Pick<ChunkResult, 'provenance'>>) =>
  provenance?.rerank ? 'rerank score' : 'score';

/** The one message the playground announces. `finished` is null until a search has completed. */
export function searchAnnouncement(searching: string[], finished: { label: string; degraded: string[] }[] | null): string {
  if (searching.length) return `Searching ${searching.join(', ')}`;
  if (!finished) return '';
  return ['Search finished', ...finished.flatMap((c) => c.degraded.map((m) => `${c.label}: ${m}`))].join('. ');
}
