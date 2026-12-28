import type { AgentUsage } from './stream-events';

export const emptyUsage = (): AgentUsage => ({ totalInputTokens: 0, totalOutputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 0 });

/** What one model request is known to have used. A count is absent when the provider never reported it. */
export type RequestUsage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Characters of the reply that arrived. */
  received: number;
};

// ESTIMATE, used where the provider reported nothing, and by the cost ceiling. Three characters per
// token overstates the count for English and for code, on purpose.
export const estimateTokens = (chars: number) => Math.max(1, Math.ceil(chars / 3));

/**
 * Adds one request to the running total; call it once, however the request ended.
 * `refused`: the model did no work unless it said otherwise (see `didNoWork`).
 */
export function countRequest(total: AgentUsage, sent: unknown, got: RequestUsage, refused: boolean): void {
  if (refused && got.input === undefined && got.output === undefined && !got.received) return;
  total.totalInputTokens += got.input ?? estimateTokens(JSON.stringify(sent).length);
  total.totalOutputTokens += got.output ?? estimateTokens(got.received);
  total.cacheReadTokens += got.cacheRead ?? 0;
  total.cacheWriteTokens += got.cacheWrite ?? 0;
}

// The connection was never made, so nothing was sent. A timeout or a reset is not here: the
// provider may have received the request.
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

/** An HTTP error response, or a connection that certainly never reached the provider. */
export function didNoWork(err: unknown): boolean {
  if (typeof (err as { status?: unknown } | null)?.status === 'number') return true;
  // The SDKs wrap the network error, sometimes more than once.
  for (let e = err as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 4; e = e.cause as typeof e, depth++) {
    if (typeof e.code === 'string' && NEVER_CONNECTED.has(e.code)) return true;
  }
  return false;
}
