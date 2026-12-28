// What the repository page derives from its URL, its chunks, its status and its refusals.
import { errorMessage } from './load';

/** 0–0 stands for "no lines named": the source is shown from the top, with nothing highlighted. */
export function parseLines(value: string | null): { startLine: number; endLine: number } {
  const match = /^(\d+)(?:-(\d+))?$/.exec(value ?? '');
  const startLine = Number(match?.[1]);
  const endLine = Number(match?.[2] ?? match?.[1]);
  return Number.isSafeInteger(endLine) && startLine >= 1 && endLine >= startLine
    ? { startLine, endLine }
    : { startLine: 0, endLine: 0 };
}

/** The query string after a change. `URLSearchParams` encodes each value, so callers pass them plain. */
export function repositorySearch(current: string, change: { path?: string | null; q?: string }): string {
  const params = new URLSearchParams(current);
  for (const [name, value] of Object.entries(change)) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  // Lines belong to the file that was open.
  if (change.path !== undefined) params.delete('lines');
  const search = params.toString();
  return search && `?${search}`;
}

export type FileChunk = { startLine: number; endLine: number; symbolName: string | null; symbolKind: string | null };

/** The first line of each chunk, with what to say there. */
export function chunkMarks(chunks: FileChunk[]): Map<number, string> {
  const labels = new Map<number, Set<string>>();
  for (const { startLine, endLine, symbolName, symbolKind } of chunks) {
    const symbol = [symbolKind, symbolName].filter(Boolean).join(' ');
    const lines = endLine > startLine ? `lines ${startLine}–${endLine}` : `line ${startLine}`;
    const at = labels.get(startLine) ?? new Set<string>();
    labels.set(startLine, at.add(symbol ? `${symbol}, ${lines}` : lines));
  }
  return new Map([...labels].map(([line, at]) => [line, `Chunk: ${[...at].join('; ')}`]));
}

/** How long a requested run may report nothing before the button is offered again. */
export const STALLED_MS = 60_000;

export type EmbedState = 'none' | 'idle' | 'running' | 'failed' | 'stalled' | 'done' | 'off';

/**
 * The status endpoint has no field for the embed job, so it is read from what the worker
 * writes: progress in `statusMessage`, and `lastError` after a failed attempt.
 */
export function embedState({ canReembed, embedEnabled, statusMessage, lastError, requested, now }: {
  canReembed: boolean;
  embedEnabled: boolean;
  statusMessage: string | null;
  lastError: string | null;
  /** When the button was pressed in this tab, and the error already stored then. */
  requested: { at: number; lastError: string | null } | null;
  now: number;
}): EmbedState {
  if (!canReembed) {
    if (!requested) return 'none';
    return embedEnabled ? 'done' : 'off';
  }
  if (statusMessage) return 'running';
  if (!requested) return 'idle';
  if (lastError && lastError !== requested.lastError) return 'failed';
  return now - requested.at < STALLED_MS ? 'running' : 'stalled';
}

type RunFields = { status: string; statusMessage: string | null; canReembed: boolean };

/**
 * Whether a run on a ready repository just ended, which can have changed its files and what the
 * header says about them. Its status stays 'ready' throughout, so that says nothing.
 */
export function runEnded(before: RunFields, after: RunFields): boolean {
  if (before.status !== 'ready' || after.status !== 'ready') return false;
  return Boolean(before.statusMessage && !after.statusMessage) || (before.canReembed && !after.canReembed);
}

/** How long to wait before asking for the status again; null to stop asking. */
export function pollDelay(state: EmbedState): number | null {
  if (state === 'running') return 3000;
  // A run that has gone quiet may still finish.
  return state === 'stalled' ? 15_000 : null;
}

/** Why a file could not be read, from the response that refused it. */
export function fileError(status: number, body: unknown, retryAfter: string | null): string {
  if (status !== 429) return errorMessage(body, `The server answered with status ${status}.`);
  const seconds = Number(retryAfter);
  const wait = seconds > 0 ? `${seconds} second${seconds === 1 ? '' : 's'}` : 'a minute';
  return `Too many files were opened. Try again in ${wait}.`;
}
